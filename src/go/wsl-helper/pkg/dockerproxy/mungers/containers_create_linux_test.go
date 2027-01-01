/*
Copyright © 2021 SUSE LLC

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package mungers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"strings"
	"testing"
	"time"

	"github.com/sirupsen/logrus"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"

	"github.com/rancher-sandbox/rancher-desktop/src/go/wsl-helper/pkg/dockerproxy"
	"github.com/rancher-sandbox/rancher-desktop/src/go/wsl-helper/pkg/dockerproxy/platform"
)

func TestNewBindManager(t *testing.T) {
	bindManager, err := newBindManager()
	// We're not testing loading the state here; if it happens to fail, we'll
	// just have to skip the test.
	if err != nil {
		t.Skipf("skipping test, got error %s", err)
	} else {
		mountPoint, err := platform.GetWSLMountPoint()
		assert.NoError(t, err)
		assert.Equal(t, path.Join(mountPoint, mountRoot), bindManager.mountRoot)
		assert.Equal(t, "docker-binds.json", path.Base(bindManager.statePath))
	}
}

func TestBindManagerPersist(t *testing.T) {
	original := &bindManager{
		mountRoot: t.TempDir(),
		statePath: path.Join(t.TempDir(), "state.json"),
	}
	// Loading a file that doesn't exist should succeed
	err := original.load()
	require.NoError(t, err)
	assert.Empty(t, original.entries)
	assert.NoFileExists(t, original.statePath)
	original.entries = map[string]bindManagerEntry{
		"foo": {
			ContainerID: "hello",
			HostPath:    "world",
		},
	}
	reserved := original.makeMount()
	err = original.persist()
	require.NoError(t, err)
	assert.FileExists(t, original.statePath)
	loaded := &bindManager{
		mountRoot: original.mountRoot,
		statePath: original.statePath,
	}
	err = loaded.load()
	require.NoError(t, err)
	assert.NotContains(t, loaded.entries, reserved)
	delete(original.entries, reserved)
	assert.Equal(t, original, loaded)
}

func TestContainersCreate(t *testing.T) {
	t.Run("bind", func(t *testing.T) {
		// Create a bind manager
		bindManager := &bindManager{
			mountRoot: t.TempDir(),
			entries:   make(map[string]bindManagerEntry),
			statePath: path.Join(t.TempDir(), "state.json"),
		}

		// Emit the request
		ctx := context.Background()
		buf := []byte(`{"HostConfig": {"Binds": ["/foo"]}}`)
		req, err := http.NewRequestWithContext(
			ctx,
			http.MethodPost,
			"http://nowhere.invalid/",
			io.NopCloser(bytes.NewReader(buf)))
		require.NoError(t, err)
		contextValue := &dockerproxy.RequestContextValue{}
		templates := make(map[string]string)
		err = bindManager.mungeContainersCreateRequest(req, contextValue, templates)
		require.NoError(t, err)

		// Handle the response
		buf, err = json.Marshal(&containersCreateResponseBody{
			ID: "hello",
		})
		require.NoError(t, err)
		resp := &http.Response{
			StatusCode:    http.StatusCreated,
			Body:          io.NopCloser(bytes.NewBuffer(buf)),
			ContentLength: int64(len(buf)),
			Request:       req,
		}
		err = bindManager.mungeContainersCreateResponse(resp, contextValue, templates)
		require.NoError(t, err)

		// Read the request body
		var requestBody struct{ HostConfig struct{ Binds []string } }
		err = readRequestBodyJSON(req, &requestBody)
		assert.NoError(t, err)
		assert.Len(t, requestBody.HostConfig.Binds, 1)

		// Read the response body
		var responseBody containersCreateResponseBody
		err = readResponseBodyJSON(resp, &responseBody)
		assert.NoError(t, err)

		// Assert state
		assert.Len(t, bindManager.entries, 1)
		var mountID string
		var entry bindManagerEntry
		for mountID, entry = range bindManager.entries {
		}
		assert.NotEmpty(t, mountID)
		assert.Equal(t, "hello", entry.ContainerID)
		assert.Equal(t, "hello", responseBody.ID)
		expectedMount := path.Join(bindManager.mountRoot, mountID)
		expectedBind := fmt.Sprintf("%s:/foo", expectedMount)
		assert.Equal(t, expectedBind, requestBody.HostConfig.Binds[0])
	})

	t.Run("mount", func(t *testing.T) {
		// Create a bind manager
		bindManager := &bindManager{
			mountRoot: t.TempDir(),
			entries:   make(map[string]bindManagerEntry),
			statePath: path.Join(t.TempDir(), "state.json"),
		}

		// Emit the request
		ctx := context.Background()
		bindPath := t.TempDir()
		buf, err := json.Marshal(map[string]any{
			"HostConfig": map[string]any{
				// The munger must skip a null mount and still translate the
				// next one.
				"Mounts": []any{nil, map[string]any{
					"Consistency": "cached",
					"Source":      bindPath,
					"Target":      "/host",
					"Type":        mountTypeBind,
				}},
			},
		})
		require.NoError(t, err)
		req, err := http.NewRequestWithContext(
			ctx,
			http.MethodPost,
			"http://nowhere.invalid/",
			io.NopCloser(bytes.NewReader(buf)))
		require.NoError(t, err)
		contextValue := &dockerproxy.RequestContextValue{}
		templates := make(map[string]string)
		err = bindManager.mungeContainersCreateRequest(req, contextValue, templates)
		require.NoError(t, err)

		// Handle the response
		buf, err = json.Marshal(&containersCreateResponseBody{
			ID: "hello",
		})
		require.NoError(t, err)
		resp := &http.Response{
			StatusCode:    http.StatusCreated,
			Body:          io.NopCloser(bytes.NewBuffer(buf)),
			ContentLength: int64(len(buf)),
			Request:       req,
		}
		err = bindManager.mungeContainersCreateResponse(resp, contextValue, templates)
		require.NoError(t, err)

		// Read the request body
		var requestBody struct {
			HostConfig struct{ Mounts []map[string]any }
		}
		err = readRequestBodyJSON(req, &requestBody)
		assert.NoError(t, err)
		assert.Len(t, requestBody.HostConfig.Mounts, 2)

		// Read the response body
		var responseBody containersCreateResponseBody
		err = readResponseBodyJSON(resp, &responseBody)
		assert.NoError(t, err)

		// Assert state
		assert.Len(t, bindManager.entries, 1)
		var mountID string
		var entry bindManagerEntry
		for mountID, entry = range bindManager.entries {
		}
		assert.NotEmpty(t, mountID)
		assert.Equal(t, "hello", entry.ContainerID)
		assert.ElementsMatch(t, []map[string]any{
			nil,
			{
				"Consistency": "cached",
				"Source":      path.Join(bindManager.mountRoot, mountID),
				"Target":      "/host",
				"Type":        mountTypeBind,
			},
		}, requestBody.HostConfig.Mounts)
		assert.Equal(t, "hello", responseBody.ID)
	})
}

func TestContainersStart(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("test requires privileges (use go test -exec sudo)")
	}

	hostPath := t.TempDir()
	bindManager := &bindManager{
		mountRoot: t.TempDir(),
		entries: map[string]bindManagerEntry{
			"mount-id": {
				ContainerID: "container-id",
				HostPath:    hostPath,
			},
		},
		statePath: path.Join(t.TempDir(), "state.json"),
		mount:     unix.Mount,
		unmount:   unix.Unmount,
	}
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"http://nowhere.invalid/",
		io.NopCloser(bytes.NewReader([]byte{})))
	require.NoError(t, err)
	resp := &http.Response{
		StatusCode:    http.StatusOK,
		Body:          io.NopCloser(bytes.NewBuffer([]byte{})),
		ContentLength: int64(0),
		Request:       req,
	}
	contextValue := &dockerproxy.RequestContextValue{}
	templates := map[string]string{
		"id": "container-id",
	}
	err = bindManager.mungeContainersStartRequest(req, contextValue, templates)
	assert.NoError(t, err)
	assert.DirExists(t, path.Join(bindManager.mountRoot, "mount-id"))

	// getBindMounts returns a map of mount point -> the mounted path, relative
	// to the root of its file system.
	// Note that this may also return items that are not bind mounts.
	getBindMounts := func() (map[string]string, error) {
		mountBuf, err := os.ReadFile("/proc/self/mountinfo")
		if err != nil {
			return nil, fmt.Errorf("could not read /proc/self/mountinfo: %w", err)
		}

		result := make(map[string]string)
		for _, line := range strings.Split(string(mountBuf), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 5 {
				continue
			}
			sourcePath := fields[3]
			destPath := fields[4]
			result[destPath] = sourcePath
		}
		return result, nil
	}

	mounts, err := getBindMounts()
	if assert.NoError(t, err) {
		assert.Contains(t, mounts, path.Join(bindManager.mountRoot, "mount-id"))
	}
	// The mounted path is relative to its file system, so it matches hostPath
	// only when the temporary directory is on the root file system.  Compare
	// device and inode instead.
	hostInfo, hostErr := os.Stat(hostPath)
	mountInfo, mountErr := os.Stat(path.Join(bindManager.mountRoot, "mount-id"))
	if assert.NoError(t, hostErr) && assert.NoError(t, mountErr) {
		assert.True(t, os.SameFile(hostInfo, mountInfo), "the mount point does not show the host directory")
	}

	err = bindManager.mungeContainersStartResponse(resp, contextValue, templates)
	assert.NoError(t, err)

	// Check that the bind mount went away
	mounts, err = getBindMounts()
	if assert.NoError(t, err) {
		assert.NotContains(t, mounts, path.Join(bindManager.mountRoot, "mount-id"))
	}
}

func TestContainerDelete(t *testing.T) {
	hostPath := t.TempDir()
	bindManager := &bindManager{
		mountRoot: t.TempDir(),
		entries: map[string]bindManagerEntry{
			"mount-id": {
				ContainerID: "container-id",
				HostPath:    hostPath,
			},
		},
		statePath: path.Join(t.TempDir(), "state.json"),
	}

	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodDelete,
		"http://nowhere.invalid/",
		io.NopCloser(bytes.NewReader([]byte{})))
	require.NoError(t, err)
	resp := &http.Response{
		StatusCode:    http.StatusNoContent,
		Body:          io.NopCloser(bytes.NewBuffer([]byte{})),
		ContentLength: int64(0),
		Request:       req,
	}
	contextValue := &dockerproxy.RequestContextValue{}
	templates := map[string]string{
		"id": "container-id",
	}

	err = bindManager.mungeContainersDeleteResponse(resp, contextValue, templates)
	assert.NoError(t, err)
	assert.Empty(t, bindManager.entries)
}

func TestPrepareMountPathKeepsFileContents(t *testing.T) {
	hostFile := path.Join(t.TempDir(), "host-file")
	require.NoError(t, os.WriteFile(hostFile, []byte("contents"), 0o600))
	bindManager := &bindManager{mountRoot: t.TempDir()}
	// A symlink to the host file stands in for a bind mount left in place.
	require.NoError(t, os.Symlink(hostFile, path.Join(bindManager.mountRoot, "mount-id")))

	require.NoError(t, bindManager.prepareMountPath(hostFile, "mount-id"))
	contents, err := os.ReadFile(hostFile)
	require.NoError(t, err)
	assert.Equal(t, "contents", string(contents))
}

func TestPrepareMountPathDoesNotOpenFIFO(t *testing.T) {
	fifo := path.Join(t.TempDir(), "fifo")
	require.NoError(t, unix.Mkfifo(fifo, 0o600))
	bindManager := &bindManager{mountRoot: t.TempDir()}
	// A symlink to the FIFO stands in for a bind mount left in place.
	require.NoError(t, os.Symlink(fifo, path.Join(bindManager.mountRoot, "mount-id")))

	done := make(chan error, 1)
	go func() { done <- bindManager.prepareMountPath(fifo, "mount-id") }()
	select {
	case err := <-done:
		assert.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("prepareMountPath blocked opening the FIFO behind the placeholder")
	}
}

func TestContainersStartUnmountsAfterPartialFailure(t *testing.T) {
	bindManager := &bindManager{
		mountRoot: t.TempDir(),
		entries: map[string]bindManagerEntry{
			"mount-a": {ContainerID: "container-id", HostPath: t.TempDir()},
			"mount-b": {ContainerID: "container-id", HostPath: t.TempDir()},
		},
		statePath: path.Join(t.TempDir(), "state.json"),
	}
	mountErr := errors.New("injected mount failure")
	var mounted, unmounted []string
	bindManager.mount = func(source, target, fstype string, flags uintptr, data string) error {
		if len(mounted) > 0 {
			return mountErr
		}
		mounted = append(mounted, target)
		return nil
	}
	bindManager.unmount = func(target string, flags int) error {
		unmounted = append(unmounted, target)
		return nil
	}
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"http://nowhere.invalid/",
		io.NopCloser(bytes.NewReader([]byte{})))
	require.NoError(t, err)
	contextValue := &dockerproxy.RequestContextValue{}
	templates := map[string]string{"id": "container-id"}

	resp := &http.Response{
		StatusCode: http.StatusInternalServerError,
		Body:       io.NopCloser(bytes.NewBuffer([]byte{})),
		Request:    req,
	}

	err = bindManager.mungeContainersStartRequest(req, contextValue, templates)
	assert.ErrorIs(t, err, mountErr)
	require.Len(t, mounted, 1)
	assert.Empty(t, unmounted, "mounts must stay in place while dockerd handles the request")
	err = bindManager.mungeContainersStartResponse(resp, contextValue, templates)
	assert.NoError(t, err)
	assert.Equal(t, mounted, unmounted)
	assert.NoFileExists(t, mounted[0])
	assert.NoDirExists(t, mounted[0])
}

func TestContainersStartResponseUnmountsAfterFailure(t *testing.T) {
	bindManager := &bindManager{mountRoot: t.TempDir()}
	unmountErr := errors.New("injected unmount failure")
	var unmounted []string
	bindManager.unmount = func(target string, flags int) error {
		unmounted = append(unmounted, target)
		if len(unmounted) == 1 {
			return unmountErr
		}
		return nil
	}
	binds := map[string]string{"mount-a": t.TempDir(), "mount-b": t.TempDir()}
	for bindKey := range binds {
		require.NoError(t, os.Mkdir(path.Join(bindManager.mountRoot, bindKey), 0o700))
	}
	contextValue := &dockerproxy.RequestContextValue{contextKey: &binds}
	resp := &http.Response{
		StatusCode: http.StatusOK,
		Body:       io.NopCloser(bytes.NewBuffer([]byte{})),
	}

	err := bindManager.mungeContainersStartResponse(resp, contextValue, map[string]string{"id": "container-id"})
	assert.ErrorIs(t, err, unmountErr)
	assert.ElementsMatch(t, []string{
		path.Join(bindManager.mountRoot, "mount-a"),
		path.Join(bindManager.mountRoot, "mount-b"),
	}, unmounted)
}

func TestPrepareMountPathStatError(t *testing.T) {
	hostFile := path.Join(t.TempDir(), "host-file")
	require.NoError(t, os.WriteFile(hostFile, nil, 0o600))
	bindManager := &bindManager{mountRoot: t.TempDir()}

	// A path through a regular file fails to stat with ENOTDIR.
	err := bindManager.prepareMountPath(path.Join(hostFile, "child"), "mount-id")
	assert.ErrorIs(t, err, unix.ENOTDIR)
}

func TestContainersCreateReleasesMountsOnFailure(t *testing.T) {
	bindManager := &bindManager{
		mountRoot: t.TempDir(),
		entries:   make(map[string]bindManagerEntry),
		statePath: path.Join(t.TempDir(), "state.json"),
	}
	missing := path.Join(t.TempDir(), "missing")
	buf := fmt.Appendf(nil, `{"HostConfig": {"Binds": ["/foo:/foo"], "Mounts": [{"Type": "bind", "Source": %q, "Target": "/bar"}]}}`, missing)
	req, err := http.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"http://nowhere.invalid/",
		io.NopCloser(bytes.NewReader(buf)))
	require.NoError(t, err)
	contextValue := &dockerproxy.RequestContextValue{}

	err = bindManager.mungeContainersCreateRequest(req, contextValue, map[string]string{})
	assert.ErrorIs(t, err, os.ErrNotExist)
	assert.Empty(t, bindManager.entries)
}

func TestContainersCreateDoesNotLogSecrets(t *testing.T) {
	var logs bytes.Buffer
	oldOutput, oldLevel := logrus.StandardLogger().Out, logrus.GetLevel()
	logrus.SetOutput(&logs)
	logrus.SetLevel(logrus.TraceLevel)
	defer func() {
		logrus.SetOutput(oldOutput)
		logrus.SetLevel(oldLevel)
	}()

	bindManager := &bindManager{
		mountRoot: t.TempDir(),
		entries:   make(map[string]bindManagerEntry),
		statePath: path.Join(t.TempDir(), "state.json"),
	}
	source := t.TempDir()
	buf := fmt.Appendf(nil, `{"Env": ["TOKEN=env-secret"], "HostConfig": {"Mounts": [
		{"Type": "volume", "Source": "share", "VolumeOptions": {"DriverConfig": {"Options": {"o": "password=mount-secret"}}}},
		{"Type": "bind", "Source": %q, "Target": "/bar"}]}}`, source)
	req, err := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"http://nowhere.invalid/",
		bytes.NewReader(buf))
	require.NoError(t, err)
	err = bindManager.mungeContainersCreateRequest(req, &dockerproxy.RequestContextValue{}, nil)
	require.NoError(t, err)

	assert.Contains(t, logs.String(), "volume:share")
	assert.Contains(t, logs.String(), "bind:"+source)
	assert.NotContains(t, logs.String(), "env-secret")
	assert.NotContains(t, logs.String(), "mount-secret")
}
