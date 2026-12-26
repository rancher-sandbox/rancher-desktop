load '../tests/helpers/load'

# Replaces the parts of the manual QASE cases RD-36, RD-51, RD-75 and RD-76 that
# don't need the UI. These other steps don't have a test in this file:
# - RD-36: use Kubernetes, and check on macOS that the app doesn't create
#   /var/run/rancher-desktop-* files.
# - RD-75: create the locked profile from the current settings.
# - RD-76: `rdctl start` refuses to change a locked setting.
#   profile/deployment.bats checks that with a user profile.
# All the cases are checked after a single app start, so the profiles and the
# docker CLI plugin links are set up before it.

local_setup() {
    # Rancher Desktop ignores the defaults profile when settings.json exists, so
    # start_container_engine must not create that file.
    RD_USE_PROFILE=true

    DOCKER_SOCKET=/var/run/docker.sock
    UNRELATED_FILE="$BATS_FILE_TMPDIR/unrelated-file"

    # On Windows the app reads an empty list from the registry as a list with one
    # empty string. It refuses to start when the list of allowed extensions
    # contains that string.
    EMPTY_LIST_BUG=https://github.com/rancher-sandbox/rancher-desktop/issues/6219
}

# Outside local_setup, because local_teardown_file needs it too.
CLI_PLUGINS="$HOME/.docker/cli-plugins"

local_teardown_file() {
    foreach_profile delete_profile
    if [[ -d $CLI_PLUGINS.saved ]]; then
        rm -rf "${CLI_PLUGINS:?}"
        mv "$CLI_PLUGINS.saved" "$CLI_PLUGINS"
    fi
}

docker_socket_state() {
    # The inode number and timestamp show whether the file was replaced. If it
    # doesn't exist, then the error message is the state.
    ls -ldi "$DOCKER_SOCKET" 2>&1 || :
}

export_profiles() { # <directory>
    mkdir "$1"
    foreach_profile export_profile "$1"
    run -0 ls "$1"
    assert_equal "${#lines[@]}" 4
}

assert_locked_list() {
    run -0 get_setting --compact-output .application.extensions.allowed.list
    if is_windows; then
        assert_output '["example/system-extension"]'
    else
        assert_output "[]"
    fi
}

assert_diagnostic() { # <plugin name in uppercase> <passed> <part of description>
    run -0 rdctl api /v1/diagnostic_checks
    assert_output
    run -0 jq_output ".checks[] | select(.id == \"RD_BIN_DOCKER_CLI_SYMLINK_$1\") | .passed, .description"
    assert_output
    assert_line "$2"
    assert_line --partial "$3"
}

@test 'factory reset' {
    factory_reset
}

@test 'create system profiles' {
    PROFILE_LOCATION=$PROFILE_SYSTEM

    PROFILE_TYPE=$PROFILE_DEFAULTS
    create_profile
    add_profile_int version 10
    add_profile_int diagnostics.connectivity.interval 6000

    PROFILE_TYPE=$PROFILE_LOCKED
    create_profile
    add_profile_int version 10
    add_profile_int diagnostics.connectivity.timeout 6000
    add_profile_bool application.extensions.allowed.enabled false
    if is_windows; then
        # An empty list would stop the app from starting; see EMPTY_LIST_BUG.
        add_profile_list application.extensions.allowed.list example/system-extension
    else
        add_profile_list application.extensions.allowed.list
    fi
}

@test 'create user profiles' {
    PROFILE_LOCATION=$PROFILE_USER

    PROFILE_TYPE=$PROFILE_DEFAULTS
    create_profile
    add_profile_int version 10
    add_profile_int diagnostics.connectivity.interval 7000
    # The system profiles don't have this field.
    add_profile_int kubernetes.port 7443

    PROFILE_TYPE=$PROFILE_LOCKED
    create_profile
    add_profile_int version 10
    add_profile_int diagnostics.connectivity.timeout 7000
    add_profile_list application.extensions.allowed.list example/user-extension
    # The system profiles don't have this field.
    add_profile_bool application.window.quitOnClose true
}

@test 'create a foreign and a dangling docker CLI plugin link' {
    skip_on_windows
    # A run that was killed leaves the original directory here. If this check
    # fails, local_teardown_file moves it back.
    assert_not_exists "$CLI_PLUGINS.saved"
    mkdir -p "$CLI_PLUGINS"
    mv "$CLI_PLUGINS" "$CLI_PLUGINS.saved"
    mkdir "$CLI_PLUGINS"

    touch "$UNRELATED_FILE"
    ln -s "$UNRELATED_FILE" "$CLI_PLUGINS/docker-buildx"
    ln -s "$BATS_FILE_TMPDIR/missing-file" "$CLI_PLUGINS/docker-compose"
}

@test 'start Rancher Desktop with the profiles' {
    docker_socket_state >"$BATS_FILE_TMPDIR/docker-socket-state"

    # start_container_engine adds its own settings to the selected profile.
    PROFILE_LOCATION=$PROFILE_SYSTEM
    PROFILE_TYPE=$PROFILE_DEFAULTS
    start_container_engine
    export_profiles "$BATS_FILE_TMPDIR/profiles-before"

    wait_for_container_engine
    wait_for_backend
}

# https://app.qase.io/case/RD-75
@test 'Rancher Desktop starts with an empty list in the locked profile' {
    skip_on_windows "Rancher Desktop refuses to start with an empty list; see $EMPTY_LIST_BUG"
    run -0 get_setting --compact-output .application.extensions.allowed.list
    assert_output "[]"
}

# https://app.qase.io/case/RD-76
@test 'settings from the system profiles win' {
    run -0 get_setting .diagnostics.connectivity.interval
    assert_output 6000
    run -0 get_setting .diagnostics.connectivity.timeout
    assert_output 6000
    assert_locked_list
}

# https://app.qase.io/case/RD-76
@test 'user profiles are ignored even for fields missing from the system profiles' {
    run -0 get_setting .kubernetes.port
    assert_output 6443
    run -0 get_setting .application.window.quitOnClose
    assert_output false
}

# https://app.qase.io/case/RD-75
# https://app.qase.io/case/RD-76
@test 'fields locked by the system profile cannot be changed' {
    run rdctl set --diagnostics.connectivity.timeout=8000
    assert_failure
    assert_output --partial 'field "diagnostics.connectivity.timeout" is locked'

    run rdctl api /v1/settings -X PUT --body \
        '{"version": 10, "application": {"extensions": {"allowed": {"list": ["example/extension"]}}}}'
    assert_failure
    assert_output --partial 'field "application.extensions.allowed.list" is locked'

    run -0 get_setting .diagnostics.connectivity.timeout
    assert_output 6000
    assert_locked_list
}

# https://app.qase.io/case/RD-36
@test 'privileged files are not created without administrative access' {
    skip_on_windows
    # With administrative access, Rancher Desktop would replace the Docker
    # socket, but only when it uses moby. It would create the macOS files below
    # with either engine.
    run -0 docker_socket_state
    assert_output "$(<"$BATS_FILE_TMPDIR/docker-socket-state")"
    run readlink "$DOCKER_SOCKET"
    refute_output "$HOME/.rd/docker.sock"

    if is_macos; then
        assert_not_exists /opt/rancher-desktop
        assert_not_exists /private/etc/sudoers.d/zzzzz-rancher-desktop-lima
    fi
}

# https://app.qase.io/case/RD-51
@test 'only the dangling docker CLI plugin link is repaired' {
    skip_on_windows
    run -0 readlink "$CLI_PLUGINS/docker-compose"
    assert_output "$HOME/.rd/bin/docker-compose"
    run -0 readlink "$CLI_PLUGINS/docker-buildx"
    assert_output "$UNRELATED_FILE"
}

# https://app.qase.io/case/RD-51
@test 'diagnostics report the foreign docker CLI plugin link' {
    skip_on_windows
    if using_containerd; then
        skip "Rancher Desktop checks the docker CLI plugin links only for moby"
    fi
    # The diagnostics can still be running when the backend is ready.
    try --max 10 --delay 3 assert_diagnostic DOCKER-BUILDX false "but points to \`$UNRELATED_FILE\`"
    # shellcheck disable=SC2016 # The backticks are literals.
    try --max 10 --delay 3 assert_diagnostic DOCKER-COMPOSE true 'through `~/.rd/bin/docker-compose`'
}

# https://app.qase.io/case/RD-76
@test 'factory reset keeps all the profiles' {
    factory_reset
    export_profiles "$BATS_FILE_TMPDIR/profiles-after"
    diff -r "$BATS_FILE_TMPDIR/profiles-before" "$BATS_FILE_TMPDIR/profiles-after"
}
