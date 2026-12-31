load '../tests/helpers/load'

# Replaces the parts of the manual QASE cases RD-36, RD-51, RD-74, RD-75, RD-76,
# and RD-188 that don't need the UI, and step 7 of RD-79. Steps without a test in
# this file:
# - RD-36: use Kubernetes.
# - RD-74 and RD-188: log in again, and check that the app starts by itself.
# - RD-76: `rdctl start` refuses to change a locked setting.
#   profile/deployment.bats checks that with a user profile.
# Most checks use the first app start, so the profiles and the docker CLI plugin
# links are set up before it. The app starts again at the end, with a locked
# profile made from the settings of the first start.

local_setup() {
    # Rancher Desktop ignores the defaults profile when settings.json exists, so
    # start_container_engine must not create that file.
    RD_USE_PROFILE=true

    DOCKER_SOCKET=/var/run/docker.sock
    UNRELATED_FILE="$BATS_FILE_TMPDIR/unrelated-file"
    PROFILE_FROM_SETTINGS="$BATS_FILE_TMPDIR/profile-from-settings"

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

assert_autostart_is_configured() {
    case $OS in
    darwin)
        assert_exists "$HOME/Library/LaunchAgents/io.rancherdesktop.autostart.plist"
        ;;
    linux)
        assert_exists "${XDG_CONFIG_HOME:-$HOME/.config}/autostart/rancher-desktop.desktop"
        ;;
    windows)
        reg.exe query 'HKCU\Software\Microsoft\Windows\CurrentVersion\Run' /v RancherDesktop
        ;;
    esac
}

skip_in_dev_mode() {
    if using_dev_mode; then
        skip "Rancher Desktop doesn't configure the automatic start in dev mode"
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
    # Rancher Desktop doesn't have this setting.
    add_profile_int diagnostics.unknownField 1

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

# The test above shows that the app has read this profile.
#
# https://app.qase.io/case/RD-79
@test 'unknown fields in a profile do not become settings' {
    run -0 rdctl list-settings
    assert_output --partial connectivity
    refute_output --partial unknownField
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
        run -0 find /var/run/ -maxdepth 1 -name 'rancher-desktop-*'
        refute_output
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

# https://app.qase.io/case/RD-75
@test 'create a locked profile from the current settings' {
    case $OS in
    darwin)
        rdctl create-profile --from-settings --output plist
        ;;
    linux)
        rdctl list-settings
        ;;
    windows)
        # The app can start with this profile, because the system profile has put
        # an entry in the list of allowed extensions; see EMPTY_LIST_BUG.
        rdctl create-profile --from-settings --output reg --type locked --hive hkcu
        ;;
    esac >"$PROFILE_FROM_SETTINGS"
}

# This has to run after the test above. Otherwise, the locked profile would
# include this setting, and the last app start would turn the automatic start on
# again.
#
# https://app.qase.io/case/RD-74
# https://app.qase.io/case/RD-188
@test 'turn on the automatic start' {
    skip_in_dev_mode
    rdctl set --application.auto-start=true
    try --max 10 --delay 1 assert_autostart_is_configured
}

# https://app.qase.io/case/RD-76
@test 'factory reset keeps all the profiles' {
    factory_reset
    export_profiles "$BATS_FILE_TMPDIR/profiles-after"
    diff -r "$BATS_FILE_TMPDIR/profiles-before" "$BATS_FILE_TMPDIR/profiles-after"
}

# https://app.qase.io/case/RD-74
# https://app.qase.io/case/RD-188
@test 'factory reset turns off the automatic start' {
    skip_in_dev_mode
    run assert_autostart_is_configured
    assert_failure
}

# https://app.qase.io/case/RD-75
@test 'replace all the profiles with the one from the settings' {
    foreach_profile delete_profile

    PROFILE_LOCATION=$PROFILE_USER
    PROFILE_TYPE=$PROFILE_LOCKED
    if is_windows; then
        reg.exe import "$(wslpath -w "$PROFILE_FROM_SETTINGS")"
    else
        cp "$PROFILE_FROM_SETTINGS" "$(profile_location)"
    fi
    assert profile_exists
}

# https://app.qase.io/case/RD-75
@test 'Rancher Desktop starts with the profile from the settings' {
    launch_the_application
    wait_for_container_engine
    wait_for_backend
}

# https://app.qase.io/case/RD-75
@test 'settings in the profile from the settings are locked' {
    # The default is 5000, and the factory reset has deleted settings.json, so
    # 6000 comes from the profile.
    run -0 get_setting .diagnostics.connectivity.interval
    assert_output 6000

    run rdctl set --diagnostics.connectivity.interval=8000
    assert_failure
    assert_output --partial 'field "diagnostics.connectivity.interval" is locked'
}
