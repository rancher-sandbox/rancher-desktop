load '../tests/helpers/load'

# Replaces the manual QASE cases RD-17, RD-46, RD-124 and RD-125. An nginx
# deployment stands in for Rancher, and a local registry for Docker Hub, which
# needs an account. The tests swap the build under test for the latest release,
# create some data, and then swap the build back. RD-46 asks for both credential
# helpers on Linux, but the tests only use the one for this host, which is `pass`
# in CI.

# Outside local_setup, because local_teardown_file needs them too.
INSTALL_DIR=/opt/rancher-desktop
NEW_BUILD_DIR=/opt/rancher-desktop.new-build

local_setup_file() {
    if ! is_linux || [[ $RD_LOCATION != system ]]; then
        skip "This test requires a system installation of Rancher Desktop on Linux"
    fi
}

local_teardown_file() {
    if [[ -e $BATS_FILE_TMPDIR/new-build-moved ]]; then
        restore_new_build
    fi
}

local_setup() {
    DOWNLOAD_DIR="$BATS_FILE_TMPDIR/release"
    NEW_VERSION_FILE="$BATS_FILE_TMPDIR/new-version"
    RELEASE_ALPINE_FILE="$BATS_FILE_TMPDIR/release-alpine-version"
    WORKLOAD_IDS_FILE="$BATS_FILE_TMPDIR/workload-ids"

    DOCKER_CONFIG_FILE="$USERPROFILE/.docker/config.json"
    NODE_PORT=30080
}

restore_new_build() {
    # BATS runs the later tests even if the new build was never moved. In that
    # case $INSTALL_DIR still has the new build, so don't delete it. Any
    # $NEW_BUILD_DIR would be from an older run.
    assert_exists "$BATS_FILE_TMPDIR/new-build-moved"
    sudo rm -rf "${INSTALL_DIR:?}"
    sudo mv "$NEW_BUILD_DIR" "$INSTALL_DIR"
    rm "$BATS_FILE_TMPDIR/new-build-moved"
}

assert_custom_settings() {
    run -0 get_setting '.application.startInBackground, .containerEngine.name, .kubernetes.version, .virtualMachine.memoryInGB'
    assert_output - <<EOF
true
$RD_CONTAINER_ENGINE
$RD_KUBERNETES_VERSION
6
EOF
}

assert_webapp_is_served() {
    run -0 try --max 60 --delay 5 curl --silent --fail "http://localhost:$NODE_PORT"
    assert_output --partial "Welcome to nginx"
}

# Print the IDs of the running registry container and of the deployment.
workload_ids() {
    ctrctl ps --quiet --no-trunc --filter name=registry
    kubectl get deployment webapp --output 'jsonpath={.metadata.uid}'
}

@test 'factory reset' {
    factory_reset
    rm -f "$DOCKER_CONFIG_FILE"
}

@test 'download the latest release' {
    try --max 3 --delay 10 gh release download --clobber \
        --repo rancher-sandbox/rancher-desktop \
        --pattern 'rancher-desktop-linux-*.zip*' \
        --dir "$DOWNLOAD_DIR"
}

@test 'replace the build under test with the release' {
    run -0 rdctl version
    assert_output
    echo "$output" >"$NEW_VERSION_FILE"

    cd "$DOWNLOAD_DIR"
    sha512sum --check --strict ./*.sha512sum

    assert_not_exists "$NEW_BUILD_DIR"
    sudo mv "$INSTALL_DIR" "$NEW_BUILD_DIR"
    touch "$BATS_FILE_TMPDIR/new-build-moved"
    sudo unzip -q "$DOWNLOAD_DIR"/*.zip -d "$INSTALL_DIR"
    sudo chmod 04755 "$INSTALL_DIR/chrome-sandbox"

    run -0 rdctl version
    refute_output "$(<"$NEW_VERSION_FILE")"
    trace "release: $output, build under test: $(<"$NEW_VERSION_FILE")"
}

@test 'start the release' {
    start_kubernetes --application.start-in-background
    wait_for_startup
    assert_custom_settings
    run -0 rdshell cat /etc/alpine-release
    assert_output
    echo "$output" >"$RELEASE_ALPINE_FILE"
    trace "Alpine version in the VM of the release: $output"
}

# If the release has started its VM only once, then the VM keeps its old files in
# /etc after the upgrade. That is a bug in the first provisioning script of
# lima-config.yaml. Once it is fixed, remove this restart to test that case too.
@test 'restart the release' {
    rdctl shutdown
    launch_the_application
    wait_for_startup
}

# https://app.qase.io/case/RD-17
@test 'deploy an app on the release' {
    kubectl create deployment webapp --image="$IMAGE_NGINX"
    kubectl create service nodeport webapp --tcp=80:80 --node-port="$NODE_PORT"
    assert_webapp_is_served
}

# https://app.qase.io/case/RD-17
@test 'run a registry with a restart policy on the release' {
    start_registry --restart always
}

# https://app.qase.io/case/RD-46
@test 'log in to the registry on the release' {
    # An earlier run may have left its login on the host.
    run "$CRED_HELPER" erase <<<"$REGISTRY"
    assert_nothing

    ctrctl tag "$IMAGE_REGISTRY" "$REGISTRY/before-upgrade"
    run ctrctl push "$REGISTRY/before-upgrade"
    assert_failure
    assert_output --regexp "(401 Unauthorized|no basic auth credentials)"

    run -0 ctrctl login --username user --password password "$REGISTRY"
    assert_output --partial "Login Succeeded"
    ctrctl push "$REGISTRY/before-upgrade"

    # Without a credential helper, the login would have stored the password in
    # the config file.
    run -0 "$CRED_HELPER" get <<<"$REGISTRY"
    assert_output --partial '"Secret":"password"'
}

@test 'upgrade to the build under test' {
    run -0 workload_ids
    assert_equal "${#lines[@]}" 2
    echo "$output" >"$WORKLOAD_IDS_FILE"

    rdctl shutdown
    restore_new_build

    run -0 rdctl version
    assert_output "$(<"$NEW_VERSION_FILE")"
}

# https://app.qase.io/case/RD-17
@test 'the new build starts with the settings from the release' {
    # start_kubernetes would overwrite the settings.
    launch_the_application
    wait_for_startup
    assert_custom_settings
}

@test 'the VM uses the image from the new build' {
    cmp "$PATH_RESOURCES/$PLATFORM"/alpine-lima-*.iso "$LIMA_HOME/0/iso"
}

# Lima keeps /etc on the data volume, so it would still have the old files after
# an upgrade. The first provisioning script in lima-config.yaml has to replace
# them. /usr/lib always comes from the current image, so it has the version that
# /etc should have too.
@test 'the VM uses the /etc files from the new image' {
    # shellcheck disable=SC2016 # The VM expands the variable.
    run -0 rdshell sh -c '. /usr/lib/os-release; echo "$VERSION_ID"'
    assert_output
    image_version=$output
    trace "Alpine version of the new image: $image_version"
    if [[ $image_version == "$(<"$RELEASE_ALPINE_FILE")" ]]; then
        skip "The VM had the same Alpine version before the upgrade, so this can't find old files"
    fi
    run -0 rdshell cat /etc/alpine-release
    assert_output "$image_version"
}

# https://app.qase.io/case/RD-17
@test 'the workloads are still running after the upgrade' {
    try --max 20 --delay 3 assert_registry_requires_login
    assert_webapp_is_served
    run -0 workload_ids
    assert_output "$(<"$WORKLOAD_IDS_FILE")"
}

# https://app.qase.io/case/RD-46
# https://app.qase.io/case/RD-124
# https://app.qase.io/case/RD-125
@test 'a new container runs after the upgrade' {
    ctrctl pull --quiet "$IMAGE_BUSYBOX"
    run -0 ctrctl run --rm "$IMAGE_BUSYBOX" uname
    assert_output Linux
}

# https://app.qase.io/case/RD-46
# https://app.qase.io/case/RD-124
# https://app.qase.io/case/RD-125
@test 'the login from the release still works' {
    ctrctl pull "$REGISTRY/before-upgrade"
    ctrctl tag "$REGISTRY/before-upgrade" "$REGISTRY/after-upgrade"
    ctrctl push "$REGISTRY/after-upgrade"
}

# https://app.qase.io/case/RD-46
@test 'log out of the registry' {
    ctrctl logout "$REGISTRY"
    run -0 "$CRED_HELPER" list
    refute_output --partial "$REGISTRY"
}
