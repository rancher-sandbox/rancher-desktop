load '../tests/helpers/load'

# Replaces the manual QASE cases RD-15 (macOS), RD-16 (Windows), RD-17 (Linux),
# RD-46, RD-124 and RD-125. An nginx deployment stands in for Rancher, and a local
# registry for Docker Hub, which needs an account. The tests replace the build
# under test with the latest release, create some data, and then install the build
# again. RD-46 asks for both credential helpers on Linux, but the tests only use
# the one for this host, which is `pass` in CI.

# Outside local_setup, because local_teardown_file needs them too.
if is_macos; then
    INSTALL_DIR="/Applications/Rancher Desktop.app"
else
    INSTALL_DIR=/opt/rancher-desktop
fi
NEW_BUILD_DIR="$INSTALL_DIR.new-build"

local_setup_file() {
    if [[ $RD_LOCATION != system ]]; then
        skip "This test requires a system installation of Rancher Desktop"
    fi
}

local_teardown_file() {
    if [[ -e $BATS_FILE_TMPDIR/new-build-removed ]]; then
        # On macOS the app can still be running here.
        rdctl shutdown || :
        if is_windows; then
            # The MSI of the build under test refuses to replace a newer release,
            # so uninstall the release first. The uninstall fails if the release
            # isn't installed.
            run_msiexec /x "$(release_dir)"/*.msi || :
        fi
        install_new_build
    fi
}

release_dir() {
    if is_windows; then
        # The Windows Installer service can't read files inside a WSL distro.
        echo "$(wslpath_from_win32_env TEMP)/rancher-desktop-release"
    else
        echo "$BATS_FILE_TMPDIR/release"
    fi
}

local_setup() {
    DOWNLOAD_DIR=$(release_dir)
    NEW_VERSION_FILE="$BATS_FILE_TMPDIR/new-version"
    RELEASE_IMAGE_FILE="$BATS_FILE_TMPDIR/release-image"
    RELEASE_ALPINE_FILE="$BATS_FILE_TMPDIR/release-alpine-version"
    WORKLOAD_IDS_FILE="$BATS_FILE_TMPDIR/workload-ids"
    KUBERNETES_VERSION_FILE="$BATS_FILE_TMPDIR/kubernetes-version"
    if [[ -e $KUBERNETES_VERSION_FILE ]]; then
        RD_KUBERNETES_VERSION=$(<"$KUBERNETES_VERSION_FILE")
    fi

    DOCKER_CONFIG_FILE="$USERPROFILE/.docker/config.json"
    NODE_PORT=30080
}

release_asset_pattern() {
    if is_linux; then
        echo 'rancher-desktop-linux-*.zip'
    elif is_macos; then
        echo "Rancher.Desktop-*-mac.$ARCH.zip"
    else
        echo 'Rancher.Desktop.Setup.*.msi'
    fi
}

# In CI, scripts/install-latest-ci.sh leaves the MSI in the TEMP directory, and
# bats.yaml has it write the file name to version.txt.
new_build_msi() {
    echo "$(wslpath_from_win32_env TEMP)/$(<"$PATH_REPO_ROOT/version.txt")"
}

run_msiexec() { # </i or /x> <MSI file without spaces in its path>
    local msi
    msi=$(host_path "$2")
    # Without -Wait, PowerShell would continue before msiexec.exe is done. Exit
    # code 3010 means that it succeeded, but that Windows needs a restart.
    powershell.exe -NoProfile -NonInteractive -Command \
        "\$code = (Start-Process msiexec.exe -Wait -PassThru -ArgumentList '$1 $msi /quiet /norestart ALLUSERS=1 WSLINSTALLED=1').ExitCode; \
         if (\$code -eq 3010) { \$code = 0 }; exit \$code"
}

remove_new_build() {
    if is_windows; then
        # The build can have a higher version than the release, and the MSI
        # refuses to downgrade.
        run_msiexec /x "$(new_build_msi)"
    else
        assert_not_exists "$NEW_BUILD_DIR"
        sudo mv "$INSTALL_DIR" "$NEW_BUILD_DIR"
    fi
    touch "$BATS_FILE_TMPDIR/new-build-removed"
}

install_release() {
    if is_windows; then
        run_msiexec /i "$DOWNLOAD_DIR"/*.msi
    elif is_macos; then
        unzip -q "$DOWNLOAD_DIR"/*.zip -d "$(dirname "$INSTALL_DIR")"
        if is_macos x86_64; then
            # bats.yaml does the same to the build under test, and explains why.
            "$PATH_REPO_ROOT/scripts/patch-guest-iso.sh" tsc_early_khz=auto tsc=reliable
        fi
    else
        sudo unzip -q "$DOWNLOAD_DIR"/*.zip -d "$INSTALL_DIR"
        sudo chmod 04755 "$INSTALL_DIR/chrome-sandbox"
    fi
}

install_new_build() {
    # BATS runs the later tests even if the new build was never removed. In that
    # case it is still installed, so don't delete it. Any $NEW_BUILD_DIR would be
    # from an older run.
    assert_exists "$BATS_FILE_TMPDIR/new-build-removed"
    if is_windows; then
        # If the release is still installed, this upgrades it.
        run_msiexec /i "$(new_build_msi)"
    else
        sudo rm -rf "${INSTALL_DIR:?}"
        sudo mv "$NEW_BUILD_DIR" "$INSTALL_DIR"
    fi
    rm "$BATS_FILE_TMPDIR/new-build-removed"
}

# macOS asks the user before a program can read a password that a program from
# another developer has stored, and CI can't answer. The helper in the release is
# signed by SUSE, but CI builds are not.
skip_unless_helper_can_read_release_login() {
    if is_macos && ! codesign --verify --test-requirement \
        '=anchor apple generic and certificate leaf[subject.OU] = "2Q6FHJR3H3"' "$CRED_HELPER"; then
        skip "macOS would ask before this unsigned build can read the login from the release"
    fi
}

lima_image() {
    basename "$PATH_RESOURCES/$PLATFORM"/alpine-lima-*.iso
}

assert_custom_settings() {
    run -0 get_setting '.application.startInBackground, .containerEngine.name, .kubernetes.version'
    assert_output - <<EOF
true
$RD_CONTAINER_ENGINE
$RD_KUBERNETES_VERSION
EOF
    # start_container_engine sets the memory size only for Lima.
    if is_unix; then
        run -0 get_setting .virtualMachine.memoryInGB
        assert_output 6
    fi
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
    rm -rf "${DOWNLOAD_DIR:?}"
    mkdir "$DOWNLOAD_DIR"
    try --max 3 --delay 10 "gh$EXE" release download --clobber \
        --repo rancher-sandbox/rancher-desktop \
        --pattern "$(release_asset_pattern)*" \
        --dir "$(host_path "$DOWNLOAD_DIR")"
}

@test 'replace the build under test with the release' {
    run -0 rdctl version
    assert_output
    echo "$output" >"$NEW_VERSION_FILE"

    cd "$DOWNLOAD_DIR"
    sha512sum --check --strict ./*.sha512sum

    remove_new_build
    install_release

    run -0 rdctl version
    refute_output "$(<"$NEW_VERSION_FILE")"
    trace "release: $output, build under test: $(<"$NEW_VERSION_FILE")"
}

# On Windows a new installation can pick its Kubernetes version before it has
# downloaded the current list of versions. It then uses the list in the release.
# If the requested version is missing from that list, Rancher Desktop starts the
# oldest minor version in the list instead.
@test 'choose a Kubernetes version from the list in the release' {
    run -0 jq --raw-output '.versions[] | ltrimstr("v") | sub("[+].*"; "")' "$PATH_RESOURCES/k3s-versions.json"
    assert_output
    if ! grep --quiet --line-regexp --fixed-strings "$RD_KUBERNETES_VERSION" <<<"$output"; then
        run -0 sort --version-sort <<<"$output"
        assert_output
        echo "${lines[-1]}" >"$KUBERNETES_VERSION_FILE"
        trace "using Kubernetes ${lines[-1]} instead of $RD_KUBERNETES_VERSION"
    fi
}

@test 'start the release' {
    start_kubernetes --application.start-in-background
    wait_for_startup
    assert_custom_settings
}

@test 'record the VM image of the release' {
    skip_on_windows "Only Lima has a VM image"
    run -0 lima_image
    assert_output
    echo "$output" >"$RELEASE_IMAGE_FILE"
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

# https://app.qase.io/case/RD-15
# https://app.qase.io/case/RD-16
# https://app.qase.io/case/RD-17
@test 'deploy an app on the release' {
    kubectl create deployment webapp --image="$IMAGE_NGINX"
    kubectl create service nodeport webapp --tcp=80:80 --node-port="$NODE_PORT"
    assert_webapp_is_served
}

# https://app.qase.io/case/RD-15
# https://app.qase.io/case/RD-16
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
    install_new_build

    run -0 rdctl version
    assert_output "$(<"$NEW_VERSION_FILE")"
}

# https://app.qase.io/case/RD-15
# https://app.qase.io/case/RD-16
# https://app.qase.io/case/RD-17
@test 'the new build starts with the settings from the release' {
    # start_kubernetes would overwrite the settings.
    launch_the_application
    wait_for_startup
    assert_custom_settings
}

@test 'the VM uses the image from the new build' {
    skip_on_windows "Only Lima has a VM image"
    run -0 lima_image
    assert_output
    # If both builds have the same image version, Rancher Desktop doesn't replace
    # the image in the VM. On macOS the comparison below would then fail, because CI
    # patches the image of each build separately, and the two files differ.
    if [[ $output == "$(<"$RELEASE_IMAGE_FILE")" ]]; then
        skip "The release has the same image, so this can't find an old one"
    fi
    cmp "$PATH_RESOURCES/$PLATFORM"/alpine-lima-*.iso "$LIMA_HOME/0/iso"
}

# Lima keeps /etc on the data volume, so it would still have the old files after
# an upgrade. The first provisioning script in lima-config.yaml has to replace
# them. /usr/lib always comes from the current image, so it has the version that
# /etc should have too.
@test 'the VM uses the /etc files from the new image' {
    skip_on_windows "Only Lima uses lima-config.yaml"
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

# https://app.qase.io/case/RD-15
# https://app.qase.io/case/RD-16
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
    skip_unless_helper_can_read_release_login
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
