load '../tests/helpers/load'

# Replaces the manual QASE case RD-42, the login and the engine switch of RD-41,
# the parts of RD-171 that check settings and installed extensions, and the
# order of the extension list in RD-92. RD-41 starts without a docker config
# file. This file starts with one, and registry/creds.bats checks the case
# without it. This file also doesn't check that the main window removes the
# navigation entries of the uninstalled extensions.

# This file always switches from moby to containerd, even when CI asks for a
# different engine. BATS loads the file again for each test, so a test that
# calls ctrctl after the switch has to set this to containerd first.
RD_CONTAINER_ENGINE=moby

# With images from ghcr.io, the allow list would refuse the extensions.
RD_USE_IMAGE_ALLOW_LIST=false

local_setup() {
    # extension-data.yaml marks only the last one as containerd_compatible.
    MOBY_ONLY_EXTENSION=docker/disk-usage-extension
    MOBY_ONLY_EXTENSION_TAG=0.2.8
    MOBY_ONLY_EXTENSION_2=prakhar1989/dive-in
    MOBY_ONLY_EXTENSION_2_TAG=0.0.8
    COMPATIBLE_EXTENSION=joycelin79/newman-extension
    COMPATIBLE_EXTENSION_TAG=0.0.7

    BEFORE_SWITCH="$BATS_FILE_TMPDIR/before-switch"
    DOCKER_CONFIG_FILE="$USERPROFILE/.docker/config.json"
}

# The extension manager loads the rdx-proxy image right before it installs the
# extensions listed in the settings. Until then, it could install an extension a
# second time while `rdctl extension install` is still busy with it.
wait_for_extension_setup() {
    wait_for_extension_manager
    try ctrctl image inspect ghcr.io/rancher-sandbox/rancher-desktop/rdx-proxy:latest
}

# The app names the directory of an extension after its base64url-encoded ID.
extension_dir() { # <extension without tag>
    echo "$PATH_EXTENSIONS/$(printf '%s' "$1" | base64 | tr '+/' '-_' | tr -d '=\n')"
}

assert_only_compatible_extension_in_settings() {
    run -0 get_setting '.application.extensions.installed | keys[]'
    assert_output "$COMPATIBLE_EXTENSION"
}

# Installing an extension writes its version.txt last.
assert_extension_installed_since_switch() {
    run -0 find "$PATH_EXTENSIONS" -name version.txt -newer "$BEFORE_SWITCH"
    assert_output
}

assert_creds_store() {
    run -0 jq --raw-output .credsStore "$DOCKER_CONFIG_FILE"
    assert_equal "docker-credential-$output" "$(basename "$CRED_HELPER" .exe)"
}

@test 'start moby with the credential helper of Docker Desktop' {
    factory_reset
    create_file "$DOCKER_CONFIG_FILE" <<<'{"credsStore": "desktop"}'
    start_container_engine
    wait_for_container_engine
    wait_for_backend
}

# https://app.qase.io/case/RD-171
@test 'install extensions' {
    wait_for_extension_setup
    # Without sorting, `rdctl extension ls` would print the extensions in the
    # order of their installation, but start at a random one. So install them in
    # reverse alphabetical order. The next test then fails without the sorting,
    # wherever the list starts.
    rdctl extension install "$MOBY_ONLY_EXTENSION_2:$MOBY_ONLY_EXTENSION_2_TAG"
    rdctl extension install "$COMPATIBLE_EXTENSION:$COMPATIBLE_EXTENSION_TAG"
    rdctl extension install "$MOBY_ONLY_EXTENSION:$MOBY_ONLY_EXTENSION_TAG"

    run -0 get_setting '.application.extensions.installed | keys[]'
    assert_line "$MOBY_ONLY_EXTENSION"
    assert_line "$MOBY_ONLY_EXTENSION_2"
    assert_line "$COMPATIBLE_EXTENSION"
    assert_exists "$(extension_dir "$MOBY_ONLY_EXTENSION")"
    assert_exists "$(extension_dir "$MOBY_ONLY_EXTENSION_2")"
}

# https://app.qase.io/case/RD-92
@test 'the extension list is in alphabetical order' {
    run -0 rdctl extension ls
    assert_output - <<EOF
Extension IDs

$MOBY_ONLY_EXTENSION:$MOBY_ONLY_EXTENSION_TAG
$COMPATIBLE_EXTENSION:$COMPATIBLE_EXTENSION_TAG
$MOBY_ONLY_EXTENSION_2:$MOBY_ONLY_EXTENSION_2_TAG
EOF
}

# https://app.qase.io/case/RD-41
# https://app.qase.io/case/RD-42
@test 'log in to a registry with docker' {
    assert_creds_store

    start_registry
    run -0 ctrctl login --username user --password password "$REGISTRY"
    assert_output --partial "Login Succeeded"
}

@test 'switch to containerd' {
    touch "$BEFORE_SWITCH"
    rdctl set --container-engine.name=containerd
    RD_CONTAINER_ENGINE=containerd
    wait_for_container_engine
}

# https://app.qase.io/case/RD-171
@test 'the switch uninstalls only the extensions that need moby' {
    # wait_for_extension_manager would return too early here, because the API
    # already answers while the extension manager is still setting up for
    # containerd.
    try --max 60 --delay 5 assert_only_compatible_extension_in_settings
    try --max 60 --delay 5 assert_extension_installed_since_switch

    # A failed install would have removed the extension from the settings.
    assert_only_compatible_extension_in_settings
    run -0 rdctl extension ls
    assert_line "$COMPATIBLE_EXTENSION:$COMPATIBLE_EXTENSION_TAG"
    refute_output --partial "$MOBY_ONLY_EXTENSION"
    refute_output --partial "$MOBY_ONLY_EXTENSION_2"
}

# https://app.qase.io/case/RD-171
@test 'the switch deletes the files of the uninstalled extensions' {
    assert_exists "$(extension_dir "$COMPATIBLE_EXTENSION")"
    # Known bug: the switch removes these extensions from the settings, but
    # doesn't delete their files. When this fails because the bug is fixed, delete
    # everything from here to the skip.
    assert_exists "$(extension_dir "$MOBY_ONLY_EXTENSION")"
    assert_exists "$(extension_dir "$MOBY_ONLY_EXTENSION_2")"
    skip "the switch leaves the files of the uninstalled extensions behind"

    assert_not_exists "$(extension_dir "$MOBY_ONLY_EXTENSION")"
    assert_not_exists "$(extension_dir "$MOBY_ONLY_EXTENSION_2")"
}

# https://app.qase.io/case/RD-41
# https://app.qase.io/case/RD-42
@test 'nerdctl uses the credentials from the docker login' {
    RD_CONTAINER_ENGINE=containerd
    start_registry
    ctrctl tag "$IMAGE_REGISTRY" "$REGISTRY/registry"
    ctrctl push "$REGISTRY/registry"
    assert_creds_store

    # Without the stored credentials the same push must fail.
    "$CRED_HELPER" erase <<<"$REGISTRY"
    run ctrctl push "$REGISTRY/registry"
    assert_failure
    assert_output --regexp "(401 Unauthorized|no basic auth credentials)"
}
