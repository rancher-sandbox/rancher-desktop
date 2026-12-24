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
}
