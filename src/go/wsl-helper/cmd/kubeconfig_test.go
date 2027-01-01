//go:build linux

/*
Copyright © 2026 SUSE LLC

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

package cmd

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const userKubeconfig = `
contexts: [{name: other}]
clusters: [{name: other}]
users: [{name: other}]
`

const rdKubeconfig = `
contexts: [{name: rancher-desktop}]
clusters: [{name: rancher-desktop}]
users: [{name: rancher-desktop}]
`

const mixedKubeconfig = `
contexts: [{name: rancher-desktop}, {name: other}]
clusters: [{name: rancher-desktop}, {name: other}]
users: [{name: rancher-desktop}, {name: other}]
`

// runKubeconfig runs the kubeconfig command the way Rancher Desktop does, with
// the path to the Windows kubeconfig in the environment.
func runKubeconfig(t *testing.T, windowsConfig string, enable bool) error {
	t.Helper()
	t.Setenv("KUBECONFIG", windowsConfig)
	flags := kubeconfigCmd.PersistentFlags()
	require.NoError(t, flags.Set("enable", strconv.FormatBool(enable)))
	t.Cleanup(func() {
		assert.NoError(t, flags.Set("enable", "true"))
	})
	return kubeconfigCmd.RunE(kubeconfigCmd, nil)
}

// verifyKubeconfig runs the kubeconfig command with --verify, the way the
// Diagnostics check does.
func verifyKubeconfig(t *testing.T, windowsConfig string) error {
	t.Helper()
	t.Setenv("KUBECONFIG", windowsConfig)
	flags := kubeconfigCmd.PersistentFlags()
	require.NoError(t, flags.Set("verify", "true"))
	t.Cleanup(func() {
		assert.NoError(t, flags.Set("verify", "false"))
	})
	return kubeconfigCmd.RunE(kubeconfigCmd, nil)
}

// setupHome creates a home directory with an empty .kube directory.  It returns
// the path to the kubeconfig in there, and a path for the Windows kubeconfig;
// neither file exists yet.
func setupHome(t *testing.T) (linkPath, windowsConfig string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	require.NoError(t, os.Mkdir(filepath.Join(home, ".kube"), 0o750))
	return filepath.Join(home, ".kube", "config"), filepath.Join(t.TempDir(), "config")
}

// setupLinkedHome creates a home directory whose .kube directory is a link to
// the directory of the Windows kubeconfig, and writes the given contents to
// that kubeconfig.  It returns the path to the Windows kubeconfig.
func setupLinkedHome(t *testing.T, contents string) (windowsConfig string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	windowsDir := t.TempDir()
	require.NoError(t, os.Symlink(windowsDir, filepath.Join(home, ".kube")))
	windowsConfig = filepath.Join(windowsDir, "config")
	require.NoError(t, os.WriteFile(windowsConfig, []byte(contents), 0o600))
	return windowsConfig
}

// assertLink checks that linkPath is still a link to target.
func assertLink(t *testing.T, linkPath, target string) {
	t.Helper()
	actual, err := os.Readlink(linkPath)
	require.NoError(t, err)
	assert.Equal(t, target, actual)
}

func TestKubeconfigVerify(t *testing.T) {
	t.Run("passes when the kubeconfig links to a Windows kubeconfig with other clusters", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(windowsConfig, []byte(mixedKubeconfig), 0o600))
		require.NoError(t, os.Symlink(windowsConfig, linkPath))
		require.NoError(t, verifyKubeconfig(t, windowsConfig))
		assertLink(t, linkPath, windowsConfig)
	})

	t.Run("keeps the link to a Windows kubeconfig with only Rancher Desktop", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(windowsConfig, []byte(rdKubeconfig), 0o600))
		require.NoError(t, os.Symlink(windowsConfig, linkPath))
		require.NoError(t, verifyKubeconfig(t, windowsConfig))
		assertLink(t, linkPath, windowsConfig)
	})

	t.Run("keeps the Windows kubeconfig when .kube links to its directory", func(t *testing.T) {
		windowsConfig := setupLinkedHome(t, rdKubeconfig)
		require.NoError(t, verifyKubeconfig(t, windowsConfig))
		assert.FileExists(t, windowsConfig)
	})

	t.Run("passes when .kube links to the directory of a Windows kubeconfig with other clusters", func(t *testing.T) {
		windowsConfig := setupLinkedHome(t, mixedKubeconfig)
		require.NoError(t, verifyKubeconfig(t, windowsConfig))
		assert.FileExists(t, windowsConfig)
	})

	t.Run("fails for a kubeconfig with other clusters", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(linkPath, []byte(mixedKubeconfig), 0o600))
		require.ErrorContains(t, verifyKubeconfig(t, windowsConfig), "contains non-rancher desktop configuration")
		assert.FileExists(t, linkPath)
	})

	t.Run("does not remove a kubeconfig with only Rancher Desktop", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(linkPath, []byte(rdKubeconfig), 0o600))
		require.NoError(t, verifyKubeconfig(t, windowsConfig))
		contents, err := os.ReadFile(linkPath)
		require.NoError(t, err)
		assert.Equal(t, rdKubeconfig, string(contents))
	})
}

func TestKubeconfigDisable(t *testing.T) {
	t.Run("nothing to remove", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, runKubeconfig(t, windowsConfig, false))
		assert.NoFileExists(t, linkPath)
	})

	t.Run("removes the link", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(windowsConfig, []byte(userKubeconfig), 0o600))
		require.NoError(t, os.Symlink(windowsConfig, linkPath))
		require.NoError(t, runKubeconfig(t, windowsConfig, false))
		_, err := os.Lstat(linkPath)
		require.ErrorIs(t, err, os.ErrNotExist)
		assert.FileExists(t, windowsConfig)
	})

	t.Run("removes the link when the Windows kubeconfig is missing", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.Symlink(windowsConfig, linkPath))
		require.NoError(t, runKubeconfig(t, windowsConfig, false))
		_, err := os.Lstat(linkPath)
		require.ErrorIs(t, err, os.ErrNotExist)
	})

	t.Run("keeps a link to another file", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		otherConfig := filepath.Join(t.TempDir(), "other")
		require.NoError(t, os.Symlink(otherConfig, linkPath))
		require.NoError(t, runKubeconfig(t, windowsConfig, false))
		target, err := os.Readlink(linkPath)
		require.NoError(t, err)
		assert.Equal(t, otherConfig, target)
	})

	t.Run("keeps a kubeconfig that is not a link", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(linkPath, []byte(userKubeconfig), 0o600))
		require.NoError(t, runKubeconfig(t, windowsConfig, false))
		contents, err := os.ReadFile(linkPath)
		require.NoError(t, err)
		assert.Equal(t, userKubeconfig, string(contents))
	})

	t.Run("keeps the Windows kubeconfig when .kube links to its directory", func(t *testing.T) {
		windowsConfig := setupLinkedHome(t, rdKubeconfig)
		require.NoError(t, runKubeconfig(t, windowsConfig, false))
		assert.FileExists(t, windowsConfig)
	})
}

func TestKubeconfigEnable(t *testing.T) {
	t.Run("creates the link", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(windowsConfig, nil, 0o600))
		require.NoError(t, runKubeconfig(t, windowsConfig, true))
		target, err := os.Readlink(linkPath)
		require.NoError(t, err)
		assert.Equal(t, windowsConfig, target)
	})

	t.Run("fails when the Windows kubeconfig is missing", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.ErrorContains(t, runKubeconfig(t, windowsConfig, true), "could not open Windows kubeconfig")
		assert.NoFileExists(t, linkPath)
	})

	t.Run("keeps the link to a Windows kubeconfig with other clusters", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(windowsConfig, []byte(mixedKubeconfig), 0o600))
		require.NoError(t, os.Symlink(windowsConfig, linkPath))
		require.NoError(t, runKubeconfig(t, windowsConfig, true))
		assertLink(t, linkPath, windowsConfig)
	})

	t.Run("keeps the Windows kubeconfig when .kube links to its directory", func(t *testing.T) {
		windowsConfig := setupLinkedHome(t, rdKubeconfig)
		require.NoError(t, runKubeconfig(t, windowsConfig, true))
		assert.FileExists(t, windowsConfig)
	})

	t.Run("replaces a kubeconfig with only Rancher Desktop", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(windowsConfig, nil, 0o600))
		require.NoError(t, os.WriteFile(linkPath, []byte(rdKubeconfig), 0o600))
		require.NoError(t, runKubeconfig(t, windowsConfig, true))
		assertLink(t, linkPath, windowsConfig)
	})

	t.Run("keeps a kubeconfig with other clusters", func(t *testing.T) {
		linkPath, windowsConfig := setupHome(t)
		require.NoError(t, os.WriteFile(windowsConfig, nil, 0o600))
		require.NoError(t, os.WriteFile(linkPath, []byte(mixedKubeconfig), 0o600))
		require.ErrorContains(t, runKubeconfig(t, windowsConfig, true), "not overwriting kubeconfig file")
		contents, err := os.ReadFile(linkPath)
		require.NoError(t, err)
		assert.Equal(t, mixedKubeconfig, string(contents))
	})
}
