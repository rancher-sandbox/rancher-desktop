package lock

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/rancher-sandbox/rancher-desktop/src/go/rdctl/pkg/client"
	"github.com/rancher-sandbox/rancher-desktop/src/go/rdctl/pkg/config"
	"github.com/rancher-sandbox/rancher-desktop/src/go/rdctl/pkg/paths"
	"github.com/rancher-sandbox/rancher-desktop/src/go/rdctl/pkg/runner"
)

const backendLockName = "backend.lock"

// Stopping and starting the backend continue after the user cancels, so these
// timeouts end the wait when the app doesn't respond.
const (
	stopTimeout  = 150 * time.Second // longer than the two minutes of polling in waitForVMState
	startTimeout = 30 * time.Second
)

type BackendLocker interface {
	Lock(ctx context.Context, appPaths *paths.Paths, action string) error
	Unlock(ctx context.Context, appPaths *paths.Paths, restart bool) error
}

type BackendLock struct {
}

type LockData struct {
	Action string `json:"action"`
}

// Lock the backend by creating the lock file and shutting down the VM.
// The lock file will be deleted if Lock returns an error (e.g. the backend couldn't be stopped).
func (lock *BackendLock) Lock(ctx context.Context, appPaths *paths.Paths, action string) error {
	if ctx.Err() != nil {
		return runner.ErrContextDone
	}
	if err := os.MkdirAll(appPaths.AppHome, 0o755); err != nil {
		return fmt.Errorf("failed to create backend lock parent directory %q: %w", appPaths.AppHome, err)
	}
	// Create an empty file whose presence signifies that the backend is locked.
	lockPath := filepath.Join(appPaths.AppHome, backendLockName)
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR|os.O_EXCL, 0o644)
	if errors.Is(err, os.ErrExist) {
		return errors.New("backend lock file already exists; if there is no snapshot operation in progress, you can remove this error with `rdctl snapshot unlock`")
	} else if err != nil {
		return fmt.Errorf("unexpected error acquiring backend lock: %w", err)
	}

	lockData := LockData{
		Action: action,
	}
	encoder := json.NewEncoder(file)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(lockData); err != nil {
		_ = file.Close()
		_ = os.Remove(lockPath)
		return fmt.Errorf("failed to write metadata file: %w", err)
	}

	if err := file.Close(); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "failed to close backend lock file descriptor: %s", err)
	}
	// Remove the lock file as soon as the user cancels. If something kills rdctl
	// during the wait below, a leftover file would block the next start of the app.
	defer context.AfterFunc(ctx, func() { _ = os.Remove(lockPath) })()
	// Finish stopping the backend even if the user cancels the operation, because
	// the app ignores a start request while the backend is stopping.
	stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), stopTimeout)
	defer cancel()
	err = ensureBackendStopped(stopCtx, action)
	if err != nil {
		_ = os.Remove(lockPath)
	}
	return err
}

// Unlock the backend by removing the lock file. Restart the VM if the file was deleted and `restart` is true.
func (lock *BackendLock) Unlock(ctx context.Context, appPaths *paths.Paths, restart bool) error {
	lockPath := filepath.Join(appPaths.AppHome, backendLockName)
	err := os.RemoveAll(lockPath)
	if err == nil && restart {
		// The backend must restart after a cancelled operation too.
		startCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), startTimeout)
		defer cancel()
		err = ensureBackendStarted(startCtx)
	}
	return err
}

func ensureBackendStarted(ctx context.Context) error {
	connectionInfo, err := config.GetConnectionInfo(true)
	if err != nil || connectionInfo == nil {
		return err
	}
	rdClient := client.NewRDClient(connectionInfo)
	desiredState := client.BackendState{
		VMState: "STARTED",
		Locked:  false,
	}
	err = rdClient.UpdateBackendState(ctx, desiredState)
	if err != nil && !errors.Is(err, client.ErrConnectionRefused) {
		return fmt.Errorf("failed to restart backend: %w", err)
	}
	return nil
}

func ensureBackendStopped(ctx context.Context, action string) error {
	connectionInfo, err := config.GetConnectionInfo(true)
	if err != nil || connectionInfo == nil {
		return err
	}

	// Ensure backend is running if the main process is running at all
	rdClient := client.NewRDClient(connectionInfo)
	state, err := rdClient.GetBackendState(ctx)
	if errors.Is(err, client.ErrConnectionRefused) {
		// If we cannot connect to the server, assume that the main
		// process is not running.
		return nil
	} else if err != nil {
		return fmt.Errorf("failed to get backend state: %w", err)
	}
	if state.VMState != "STARTED" && state.VMState != "DISABLED" {
		return fmt.Errorf("Rancher Desktop state is %v. It must be fully running or fully shut down to perform the action: %s", state.VMState, action)
	}

	// Stop and lock the backend
	desiredState := client.BackendState{
		VMState: "STOPPED",
		Locked:  true,
	}
	if err := rdClient.UpdateBackendState(ctx, desiredState); err != nil {
		return fmt.Errorf("failed to stop backend: %w", err)
	}
	if err := waitForVMState(ctx, rdClient, []string{"STOPPED"}); err != nil {
		return fmt.Errorf("error waiting for backend to stop: %w", err)
	}

	return nil
}

// Normally snapshots can be created at state STARTED or DISABLED
func waitForVMState(ctx context.Context, rdClient client.RDClient, desiredStates []string) error {
	interval := 1 * time.Second
	numIntervals := 120
	for range numIntervals {
		state, err := rdClient.GetBackendState(ctx)
		if err != nil {
			return fmt.Errorf("failed to poll backend state: %w", err)
		}
		if slices.Contains(desiredStates, state.VMState) {
			return nil
		}
		if state.VMState == "ERROR" {
			return errors.New("the backend reported an error")
		}
		time.Sleep(interval)
	}
	return fmt.Errorf("timed out waiting for backend state in %s", desiredStates)
}
