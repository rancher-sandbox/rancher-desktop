delete_all_snapshots() {
    run rdctl snapshot list --json
    assert_success
    # On Windows, executing native Windows executables consumes stdin.
    # https://github.com/microsoft/WSL/issues/10429
    # Work around the issue by using `run` to populate `${lines[@]}` ahead of
    # time, so that we don't need the buffer during the loop.
    run jq_output .name
    assert_success
    local name
    for name in "${lines[@]}"; do
        rdctl snapshot delete "$name"
    done
    run rdctl snapshot list
    assert_success
    assert_output --partial 'No snapshots'
}

# reset-and-restore.bats and failed-snapshots.bats use the functions below. Both
# files set SNAPSHOT to the name of their snapshot.

create_containers_for_snapshot() {
    ctrctl pull --quiet "$IMAGE_BUSYBOX"
    ctrctl run --detach --restart=always --name restart-always "$IMAGE_BUSYBOX" sleep inf
    ctrctl run --detach --restart=no --name restart-no "$IMAGE_BUSYBOX" sleep inf
    ctrctl exec restart-always sh -c 'echo kept >/marker'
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

create_profiles_that_differ_from_snapshot() {
    PROFILE_TYPE=$PROFILE_DEFAULTS
    create_profile
    add_profile_int version 10
    add_profile_bool application.hideNotificationIcon true
    add_profile_bool containerEngine.allowedImages.enabled true
    # failed-snapshots.bats pulls an image while this profile applies.
    add_profile_list containerEngine.allowedImages.patterns docker.io ghcr.io

    PROFILE_TYPE=$PROFILE_LOCKED
    create_profile
    add_profile_int version 10
    add_profile_bool kubernetes.options.traefik false
    # failed-snapshots.bats moves settings.json away while the app is running.
    # Without the next two settings, the app would then go back to its default
    # container engine and Kubernetes version.
    add_profile_string containerEngine.name "$RD_CONTAINER_ENGINE"
    add_profile_string kubernetes.version "$RD_KUBERNETES_VERSION"
}
