load '../helpers/load'

# Replaces the parts of the manual QASE cases RD-180 and RD-181 that check
# containers, images, and the backend lock, and shows for RD-179 that the app
# reads the defaults profile. The Playwright tests in e2e/ check the dialogs and
# pages. RD-180 and RD-181 also change the Kubernetes version after the failure,
# and this file doesn't.

# The defaults profile turns the allow list on. settings.json needs to have it
# off, so that the tests can tell which of the two applies.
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
}

@test 'start containers' {
    create_containers_for_snapshot
}

# The test of the failed restore needs a snapshot.
@test 'create a snapshot while the app is not running' {
    # The app reads the profiles only when it starts, so it has to be down before
    # the next test creates them. Shutting it down before creating the snapshot
    # also avoids a restart of the VM.
    rdctl shutdown
    rdctl snapshot create "$SNAPSHOT"
    assert_only_good_snapshot_exists
}

# https://app.qase.io/case/RD-179
@test 'create profiles that differ from settings.json' {
    create_profiles_that_differ_from_snapshot
}

# https://app.qase.io/case/RD-179
@test 'the defaults profile does not apply with a settings file' {
    launch_the_application
    wait_for_startup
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
    # can only come from the defaults profile. reset-and-restore.bats creates the
    # same profile, but expects false after a restore. Because the profile works
    # here, that false must come from the snapshot.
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
