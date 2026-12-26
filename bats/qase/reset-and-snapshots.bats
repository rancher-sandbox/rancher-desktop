load '../tests/helpers/load'

# Replaces the parts of the manual QASE cases RD-13, RD-14, RD-173, RD-174
# and RD-177 to RD-181 that check containers, images, locked settings and the
# backend lock. The Playwright tests in qase/ check the dialogs and pages.
# snapshots/create-use-snapshot.bats checks that a restore brings back a setting
# and a pod. These steps don't have a test:
# - RD-14: with containerd, the reset also deletes the images in the k8s.io
#   namespace.
# - RD-179: the settings in a snapshot win over a defaults profile.
# - RD-180 and RD-181: after the failure, change settings and deploy to
#   Kubernetes.

local_setup_file() {
    RD_USE_RAMDISK=false # interferes with deleting $PATH_APP_HOME
}

local_setup() {
    SNAPSHOT=with-containers
    BACKEND_LOCK="$PATH_APP_HOME/backend.lock"
}

local_teardown_file() {
    foreach_profile delete_profile
}

assert_container_data() {
    run -0 ctrctl exec restart-always cat /marker
    assert_output "kept"
}

assert_only_restart_always_is_running() {
    run -0 ctrctl ps --format '{{.Names}}'
    assert_line restart-always
    refute_line restart-no
    run -0 ctrctl ps --all --format '{{.Names}}'
    assert_line restart-no
}

assert_only_good_snapshot_exists() {
    run -0 ls "$PATH_SNAPSHOTS"
    assert_equal "${#lines[@]}" 1
    run -0 rdctl snapshot list --json
    assert_output
    run -0 jq_output .name
    assert_output "$SNAPSHOT"
}

assert_snapshot_operation_refused() { # <operation> <name>
    run rdctl snapshot "$1" "$2"
    assert_failure
    assert_output --partial "backend lock file already exists"
}

assert_create_without_settings_fails() {
    mv "$PATH_CONFIG_FILE" "$BATS_FILE_TMPDIR/settings.json"
    run rdctl snapshot create broken
    assert_failure
    assert_output --partial "settings.json"
    assert_only_good_snapshot_exists
    assert_not_exists "$BACKEND_LOCK"
}

@test 'factory reset and delete all the snapshots' {
    delete_all_snapshots
    factory_reset
}

@test 'start Rancher Desktop' {
    start_kubernetes
    wait_for_startup
    run -0 get_setting .kubernetes.options.traefik
    assert_output true
}

@test 'start containers' {
    ctrctl pull --quiet "$IMAGE_BUSYBOX"
    ctrctl run --detach --restart=always --name restart-always "$IMAGE_BUSYBOX" sleep inf
    ctrctl run --detach --restart=no --name restart-no "$IMAGE_BUSYBOX" sleep inf
    ctrctl exec restart-always sh -c 'echo kept >/marker'
}

# https://app.qase.io/case/RD-177
@test 'creating a second snapshot is refused while one is being created' {
    # Close fd 3. If an assertion fails before the `wait` below, bats would
    # otherwise hang until this process exits.
    rdctl snapshot create "$SNAPSHOT" 3>&- &
    create_pid=$!
    try --max 30 --delay 1 assert_exists "$BACKEND_LOCK"

    assert_snapshot_operation_refused create second

    wait "$create_pid"
    assert_only_good_snapshot_exists
}

# https://app.qase.io/case/RD-13
@test 'resetting Kubernetes keeps images and containers' {
    wait_for_startup
    # Creating the snapshot has restarted the VM, and that stopped restart-no.
    # Start it again, so that the checks below fail if the reset does nothing.
    ctrctl start restart-no
    run -0 ctrctl ps --format '{{.Names}}'
    assert_line restart-no

    rdctl reset --k8s
    wait_for_startup

    ctrctl image inspect "$IMAGE_BUSYBOX"
    try assert_only_restart_always_is_running
    assert_container_data
}

# https://app.qase.io/case/RD-14
@test 'resetting the VM deletes images and containers' {
    rdctl reset --vm
    wait_for_startup

    run ctrctl image inspect "$IMAGE_BUSYBOX"
    assert_failure
    # Use refute_output, because refute_line fails when the list is empty.
    run -0 ctrctl ps --all --format '{{.Names}}'
    refute_output --partial restart-
}

# https://app.qase.io/case/RD-177
@test 'other snapshot operations are refused during a restore' {
    # Close fd 3. If an assertion fails before the `wait` below, bats would
    # otherwise hang until this process exits.
    rdctl snapshot restore "$SNAPSHOT" 3>&- &
    restore_pid=$!
    try --max 30 --delay 1 assert_exists "$BACKEND_LOCK"

    assert_snapshot_operation_refused create second
    assert_snapshot_operation_refused restore "$SNAPSHOT"

    wait "$restore_pid"
    assert_only_good_snapshot_exists
}

# https://app.qase.io/case/RD-173
# https://app.qase.io/case/RD-174
@test 'the VM restarts with the restored containers and their data' {
    wait_for_startup
    try assert_only_restart_always_is_running
    assert_container_data
    rdctl shutdown
}

# https://app.qase.io/case/RD-179
@test 'create a locked profile that differs from the snapshot' {
    PROFILE_TYPE=$PROFILE_LOCKED
    create_profile
    add_profile_int version 10
    add_profile_bool kubernetes.options.traefik false
    # A later test deletes settings.json while the app is running. The app then
    # goes back to its defaults, except for locked settings.
    add_profile_string containerEngine.name "$RD_CONTAINER_ENGINE"
    add_profile_string kubernetes.version "$RD_KUBERNETES_VERSION"
}

# https://app.qase.io/case/RD-178
@test 'the backend does not start while it is locked' {
    # No snapshot is being created, although the lock file says so.
    echo '{"action": "Creating snapshot"}' >"$BACKEND_LOCK"
    launch_the_application
    RD_TIMEOUT=10s try --max 30 --delay 5 rdctl api /v1/backend_state

    # Give the backend time to start, in case the app ignores the lock.
    sleep 10
    run -0 rdctl api /v1/backend_state
    assert_output
    run -0 jq_output '"\(.vmState) \(.locked)"'
    assert_output "STOPPED true"
}

# https://app.qase.io/case/RD-178
@test 'the backend starts once it is unlocked' {
    rdctl snapshot unlock
    wait_for_startup
}

# https://app.qase.io/case/RD-179
@test 'the locked profile overrides the restored settings' {
    run -0 get_setting .kubernetes.options.traefik
    assert_output false

    # The profile didn't exist yet during the first restore.
    rdctl snapshot restore "$SNAPSHOT"
    wait_for_startup
    run -0 get_setting .kubernetes.options.traefik
    assert_output false
}

# https://app.qase.io/case/RD-180
@test 'failing to create a snapshot deletes the partial snapshot' {
    assert_create_without_settings_fails
}

# https://app.qase.io/case/RD-180
@test 'the VM restarts with its containers after the failed create' {
    wait_for_startup
    try assert_only_restart_always_is_running
    assert_container_data
}

# https://app.qase.io/case/RD-180
@test 'failing to create a snapshot does not start the app' {
    rdctl shutdown
    assert_create_without_settings_fails
    # Give the app time to start, in case the command has launched it.
    sleep 10
    run rdctl api /v1/backend_state
    assert_failure
    # The next test checks that a failed restore deletes this file.
    mv "$BATS_FILE_TMPDIR/settings.json" "$PATH_CONFIG_FILE"
}

# https://app.qase.io/case/RD-181
@test 'failing to restore a snapshot deletes the settings and the VM' {
    rm "$PATH_SNAPSHOTS"/*/settings.json
    run rdctl snapshot restore "$SNAPSHOT"
    assert_failure
    assert_output --partial "settings.json"

    assert_not_exists "$PATH_CONFIG_FILE"
    if is_unix; then
        assert_not_exists "$LIMA_HOME"
    fi
    assert_not_exists "$BACKEND_LOCK"
}

# https://app.qase.io/case/RD-181
@test 'Rancher Desktop starts with an empty VM after the failed restore' {
    start_kubernetes
    wait_for_startup
    run -0 ctrctl ps --all --format '{{.Names}}'
    refute_output --partial restart-
    ctrctl run --detach --restart=always --name after-reset "$IMAGE_BUSYBOX" sleep inf
    run -0 ctrctl ps --format '{{.Names}}'
    assert_line after-reset
}

@test 'delete the snapshot' {
    delete_all_snapshots
}
