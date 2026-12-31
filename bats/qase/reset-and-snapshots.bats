load '../tests/helpers/load'

# Replaces the parts of the manual QASE cases RD-13, RD-14, RD-173, RD-174
# and RD-177 to RD-181 that check containers, images, profiles and the backend
# lock. The Playwright tests in qase/ check the dialogs and pages.
# snapshots/create-use-snapshot.bats checks that a restore brings back a setting
# and a pod. RD-180 and RD-181 also change the Kubernetes version after the
# failure, and this file doesn't.

# The defaults profile below turns the allow list on, so the snapshot needs to
# have it off.
RD_USE_IMAGE_ALLOW_LIST=false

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

list_kubernetes_images() {
    CONTAINERD_NAMESPACE=k8s.io nerdctl images --format '{{.Repository}}'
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

assert_settings_and_kubernetes_work() {
    run -0 get_setting .application.startInBackground
    assert_output false
    rdctl set --application.start-in-background=true
    run -0 get_setting .application.startInBackground
    assert_output true

    kubectl create deployment after-failure --image="$IMAGE_BUSYBOX" -- sleep inf
    try --max 60 --delay 5 assert_kube_deployment_available after-failure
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
    # nerdctl often needs more than one try to start a container after the VM has
    # restarted; see https://github.com/containerd/nerdctl/issues/665.
    try ctrctl start restart-no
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
    # With moby, Kubernetes shares the images of the container engine.
    if using_containerd; then
        # K3s doesn't use this image, so it won't pull it again after the reset.
        CONTAINERD_NAMESPACE=k8s.io nerdctl pull --quiet "$IMAGE_ALPINE"
        run -0 list_kubernetes_images
        assert_line "$IMAGE_ALPINE"
    fi

    rdctl reset --vm
    wait_for_startup

    run ctrctl image inspect "$IMAGE_BUSYBOX"
    assert_failure
    # Use refute_output, because refute_line fails when the list is empty.
    run -0 ctrctl ps --all --format '{{.Names}}'
    refute_output --partial restart-
    if using_containerd; then
        run -0 list_kubernetes_images
        refute_output --partial "$IMAGE_ALPINE"
    fi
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
@test 'create profiles that differ from the snapshot' {
    PROFILE_TYPE=$PROFILE_DEFAULTS
    create_profile
    add_profile_int version 10
    add_profile_bool application.hideNotificationIcon true
    add_profile_bool containerEngine.allowedImages.enabled true
    # A later test pulls an image while this profile applies.
    add_profile_list containerEngine.allowedImages.patterns docker.io ghcr.io

    PROFILE_TYPE=$PROFILE_LOCKED
    create_profile
    add_profile_int version 10
    add_profile_bool kubernetes.options.traefik false
    # A later test deletes settings.json while the app is running. The app then
    # goes back to its defaults, except for the settings in the profiles.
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
@test 'only the locked profile overrides the restored settings' {
    run -0 get_setting .kubernetes.options.traefik
    assert_output false

    # The profiles didn't exist yet during the first restore.
    rdctl snapshot restore "$SNAPSHOT"
    wait_for_startup
    run -0 get_setting .kubernetes.options.traefik
    assert_output false
    run -0 get_setting .application.hideNotificationIcon
    assert_output false
    run -0 get_setting .containerEngine.allowedImages.enabled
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

# https://app.qase.io/case/RD-179
@test 'the defaults profile applies without a settings file' {
    # The failed create has restarted the backend without settings.json, so true
    # can only come from the defaults profile. This shows that the app reads the
    # profile, and that the restore test above got false from the snapshot.
    run -0 get_setting .application.hideNotificationIcon
    assert_output true
    run -0 get_setting .containerEngine.allowedImages.enabled
    assert_output true
}

# https://app.qase.io/case/RD-180
@test 'settings and Kubernetes work after the failed create' {
    assert_settings_and_kubernetes_work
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

# https://app.qase.io/case/RD-181
@test 'settings and Kubernetes work after the failed restore' {
    assert_settings_and_kubernetes_work
}

@test 'delete the snapshot' {
    delete_all_snapshots
}
