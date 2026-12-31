load '../tests/helpers/load'

# Replaces the manual QASE cases RD-54, RD-55, RD-56, RD-85 and RD-86. They ask
# on which host addresses Kubernetes services and published container ports
# answer. RD_LOCATION tells whether Rancher Desktop is installed for all users
# (RD-54, RD-85) or for the current user (RD-55, RD-56, RD-86). The cases also
# look for the listeners with netstat, but these tests only connect to them.
#
# containers/published-ports.bats checks the ports published in the default
# namespace of an installation for all users.

local_setup() {
    skip_on_unix
    if ! using_windows_exe; then
        skip "This test requires the Windows executables"
    fi
    NODE_PORT_1=32000
    NODE_PORT_2=31000
}

installed_for_all_users() {
    [[ $RD_LOCATION == system ]]
}

# Unlike skip_unless_host_ip, this fails if the host doesn't have a WSL adapter
# with an IP address.
require_host_ip() {
    find_host_ip
    assert [ -n "$HOST_IP" ]
}

assert_nginx_answers() { # <address> <port>
    run -0 try --max 30 --delay 5 curl --silent --show-error --fail "http://$1:$2"
    assert_output --partial "Welcome to nginx!"
}

# Call this only after the port has answered on another address or at another
# time. Otherwise it also passes if the port was never forwarded.
assert_connection_refused() { # <address> <port>
    run curl --silent --show-error --max-time 30 "http://$1:$2"
    # 7 is "failed to connect". A timeout would be 28.
    assert_failure 7
}

assert_answers_only_on_localhost() { # <port>
    require_host_ip
    assert_nginx_answers 127.0.0.1 "$1"
    assert_connection_refused "$HOST_IP" "$1"
}

assert_answers_on_all_addresses() { # <port>
    require_host_ip
    assert_nginx_answers 127.0.0.1 "$1"
    assert_nginx_answers "$HOST_IP" "$1"
}

assert_localhost_only_setting() { # <true or false>
    run -0 get_setting .kubernetes.ingress.localhostOnly
    assert_output "$1"
}

run_nginx() { # <name> <published port>
    ctrctl pull --quiet "$IMAGE_NGINX"
    ctrctl run --detach --name "$1" --publish "$2" "$IMAGE_NGINX"
}

create_node_port_service() { # <name> <node port>
    kubectl create deployment "$1" --image="$IMAGE_NGINX"
    kubectl create service nodeport "$1" --tcp=80:80 --node-port="$2"
    try --max 60 --delay 5 assert_kube_deployment_available "$1"
}

@test 'factory reset' {
    factory_reset
}

@test 'start Rancher Desktop' {
    start_kubernetes
    wait_for_startup
}

# https://app.qase.io/case/RD-85
# https://app.qase.io/case/RD-86
@test 'only an installation for the current user starts with localhostOnly' {
    if installed_for_all_users; then
        assert_localhost_only_setting false
    else
        assert_localhost_only_setting true
    fi
}

@test 'create two NodePort services' {
    create_node_port_service nginx-1 "$NODE_PORT_1"
    create_node_port_service nginx-2 "$NODE_PORT_2"
}

# https://app.qase.io/case/RD-85
@test 'NodePort services of an installation for all users answer on all addresses' {
    if ! installed_for_all_users; then
        skip "This test requires an installation for all users"
    fi
    assert_answers_on_all_addresses "$NODE_PORT_1"
    assert_answers_on_all_addresses "$NODE_PORT_2"
}

# https://app.qase.io/case/RD-86
@test 'NodePort services of an installation for the current user answer only on localhost' {
    if installed_for_all_users; then
        skip "This test requires an installation for the current user"
    fi
    assert_answers_only_on_localhost "$NODE_PORT_1"
    assert_answers_only_on_localhost "$NODE_PORT_2"
}

# https://app.qase.io/case/RD-54
@test 'a port published in another containerd namespace answers until the container is deleted' {
    if ! using_containerd; then
        skip "Only containerd has namespaces"
    fi
    CONTAINERD_NAMESPACE=qase
    nerdctl namespace create "$CONTAINERD_NAMESPACE"
    run_nginx namespaced 8090:80
    if installed_for_all_users; then
        assert_answers_on_all_addresses 8090
    else
        assert_answers_only_on_localhost 8090
    fi

    ctrctl rm --force namespaced
    try --max 12 --delay 5 assert_connection_refused 127.0.0.1 8090
    if installed_for_all_users; then
        try --max 12 --delay 5 assert_connection_refused "$HOST_IP" 8090
    fi
}

# RD-55 runs this with moby, and RD-56 with containerd. Both expect a port that
# is published without an address to answer on all host addresses. But without an
# installation for all users, Rancher Desktop publishes every port on 127.0.0.1.
#
# https://app.qase.io/case/RD-55
# https://app.qase.io/case/RD-56
@test 'container ports of an installation for the current user answer only on localhost' {
    if installed_for_all_users; then
        skip "containers/published-ports.bats checks an installation for all users"
    fi
    run_nginx localhost-port 127.0.0.1:8091:80
    assert_answers_only_on_localhost 8091

    run_nginx any-address-port 8092:80
    assert_answers_only_on_localhost 8092
}

# https://app.qase.io/case/RD-85
@test 'localhostOnly restricts NodePort services to localhost' {
    if ! installed_for_all_users; then
        skip "An installation for the current user always has this setting"
    fi
    k3s_pid=$(get_service_pid k3s)
    rdctl set --kubernetes.ingress.localhost-only
    trace "Wait until k3s has restarted"
    try --max 30 --delay 5 refute_service_pid k3s "$k3s_pid"
    wait_for_startup

    assert_localhost_only_setting true
    assert_answers_only_on_localhost "$NODE_PORT_1"
    assert_answers_only_on_localhost "$NODE_PORT_2"
}
