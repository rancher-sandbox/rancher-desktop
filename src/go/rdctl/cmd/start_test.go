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
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"github.com/stretchr/testify/require"
)

func TestStartWaitWithoutSettings(t *testing.T) {
	var polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/settings":
			fmt.Fprint(w, "{}")
		case r.Method == http.MethodGet && r.URL.Path == "/v1/backend_state":
			if polls.Add(1) == 1 {
				fmt.Fprint(w, `{"vmState":"STARTING"}`)
			} else {
				fmt.Fprint(w, `{"vmState":"STARTED"}`)
			}
		default:
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			http.Error(w, "unexpected request", http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)

	host, port, _ := strings.Cut(strings.TrimPrefix(server.URL, "http://"), ":")
	configFile := filepath.Join(t.TempDir(), "rd-engine.json")
	require.NoError(t, os.WriteFile(configFile,
		[]byte(fmt.Sprintf(`{"user":"test","password":"test","host":%q,"port":%s}`, host, port)), 0600))
	configFlag := rootCmd.PersistentFlags().Lookup("config-path")
	oldConfigPath := configFlag.Value.String()
	t.Cleanup(func() { require.NoError(t, configFlag.Value.Set(oldConfigPath)) })
	require.NoError(t, configFlag.Value.Set(configFile))

	ctx := context.Background()
	set := &cobra.Command{Use: "set"}
	set.SetContext(ctx)
	require.EqualError(t, doSetCommand(set), "set command: no settings to change were given")

	start := &cobra.Command{Use: "start"}
	start.SetContext(ctx)
	oldWaitForStart, oldWaitTimeout := waitForStart, waitTimeout
	t.Cleanup(func() { waitForStart, waitTimeout = oldWaitForStart, oldWaitTimeout })
	waitForStart, waitTimeout = true, 10*time.Second

	require.NoError(t, doStartOrSetCommand(start))
	require.EqualValues(t, 2, polls.Load())
}
