load '../tests/helpers/load'

# Replaces the manual QASE case RD-187. The tests run inside a WSL distro, and
# start_container_engine enables the integration for that distro. Steps without
# a test in this file:
# - Enable and disable the integration in the Preferences window.
# - Enable the integration again after a factory reset. That is the same as the
#   first start here.

local_setup_file() {
    skip_on_unix "WSL integration exists only on Windows."
}

local_setup() {
    KUBECONFIG_LINK="$HOME/.kube/config"
}

# Run a helper such as kubectl or ctrctl with the Linux tools that Rancher Desktop
# provides to WSL distros, even if the tests use the Windows executables.
with_linux_tools() { # <command>...
    local EXE=""
    local PLATFORM=linux
    "$@"
}

# Rancher Desktop restarts the VM to apply this setting. Wait for that, because it
# can't apply another change during the restart.
set_integration() { # true|false
    local k3s_pid
    k3s_pid=$(get_service_pid k3s)
    run -0 get_setting .version
    assert_output
    rdctl api settings -X PUT --input - <<EOF
{ "version": $output, "WSL": { "integrations": { "$WSL_DISTRO_NAME": $1 } } }
EOF
    trace "Wait until k3s has restarted"
    try --max 30 --delay 5 refute_service_pid k3s "$k3s_pid"
    wait_for_startup
}

assert_kubeconfig_is_linked() {
    run -0 readlink "$KUBECONFIG_LINK"
    assert_output "$(wslpath_from_win32_env USERPROFILE)/.kube/config"
}

assert_kubectl_works() {
    run -0 with_linux_tools kubectl get pods --all-namespaces
    assert_output --partial coredns
}

# The integration adds the plugin directory to the docker CLI's config file.
# Without that entry, the CLI can't find the compose plugin. This doesn't depend
# on the container engine.
docker_compose_version() {
    with_linux_tools docker compose version
}

assert_integration_works() {
    # The app sets up the integration in the background.
    try --max 12 --delay 5 assert_kubeconfig_is_linked
    try --max 12 --delay 5 assert_kubectl_works
    try --max 12 --delay 5 with_linux_tools get_container_engine_info
    try --max 12 --delay 5 docker_compose_version
}

assert_integration_is_removed() {
    assert_link_not_exists "$KUBECONFIG_LINK"
    run docker_compose_version
    assert_failure
    # nerdctl doesn't depend on the integration.
    if using_docker; then
        # The socket's file can outlive the process that served it.
        run with_linux_tools docker ps
        assert_failure
        assert_output --partial docker.sock
    fi
}

# wsl-proxy runs in the default network namespace. rdctl shell would enter the
# namespace of the container engine instead.
wsl_proxy_connections() {
    run -0 wsl netstat -ntp
    assert_output
    awk '/ESTABLISHED/ && /wsl-proxy/' <<<"$output"
}

assert_wsl_proxy_is_connected() {
    run -0 wsl_proxy_connections
    assert_output
}

assert_wsl_proxy_is_idle() {
    run -0 wsl_proxy_connections
    refute_output
}

@test 'factory reset' {
    factory_reset
}

@test 'start Rancher Desktop' {
    start_kubernetes
    wait_for_startup
}

# https://app.qase.io/case/RD-187
@test 'the integration works' {
    assert_integration_works
}

# https://app.qase.io/case/RD-187
@test 'wsl-proxy closes its connections when the client exits' {
    # The watch keeps a connection to the Kubernetes API open.
    timeout 60 "$PATH_RESOURCES/linux/bin/kubectl" --context rancher-desktop \
        get namespaces --watch </dev/null >/dev/null 2>&1 3>&- 4>&- &
    pid=$!
    try --max 20 --delay 1 assert_wsl_proxy_is_connected

    kill "$pid"
    try --max 20 --delay 1 assert_wsl_proxy_is_idle
}

# https://app.qase.io/case/RD-187
@test 'disabling the integration removes it from the distro' {
    set_integration false
    try --max 12 --delay 5 assert_integration_is_removed
    # The container engine doesn't depend on the integration.
    get_container_engine_info
}

# https://app.qase.io/case/RD-187
@test 'the integration works after it is enabled again' {
    set_integration true
    assert_integration_works
}

# https://app.qase.io/case/RD-187
@test 'the integration works after a restart' {
    rdctl shutdown
    # Unlike start_kubernetes, this doesn't write a new settings file.
    launch_the_application
    wait_for_startup
    assert_integration_works
}
