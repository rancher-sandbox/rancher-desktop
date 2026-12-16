# bats file_tags=opensuse

load '../helpers/load'

@test 'factory reset' {
    factory_reset
}

@test 'start container engine' {
    start_container_engine
    wait_for_container_engine
}

verify_host_connectivity() {
    run ctrctl run --rm "$IMAGE_BUSYBOX" timeout -s INT 10 ping -c 5 "$1"
    assert_success
    assert_output --partial "5 packets transmitted, 5 packets received, 0% packet loss"
}

# Some networks drop pings, so the test can only pass where the host itself
# gets a reply.
skip_unless_network_allows_ping() {
    local address=$1
    local -a ping_once
    if is_windows; then
        ping_once=(ping.exe -n 1 -w 5000 "$address")
    elif is_macos; then
        ping_once=(ping -c 1 -t 5 "$address")
    else
        ping_once=(ping -c 1 -W 5 "$address")
    fi
    if ! "${ping_once[@]}" >/dev/null; then
        skip "The host itself cannot ping $address"
    fi
}

@test 'ping an external address from a container' {
    skip_unless_network_allows_ping 1.1.1.1
    verify_host_connectivity 1.1.1.1
}

@test 'ping host.docker.internal from a container' {
    verify_host_connectivity "host.docker.internal"
}

@test 'ping host.rancher-desktop.internal from a container' {
    verify_host_connectivity "host.rancher-desktop.internal"
}

@test 'host-gateway resolves to the host outside the VM' {
    if ! using_docker; then
        skip "This test requires Moby"
    fi

    if is_windows; then
        # The WSL distro doesn't include getent.
        host_ip=192.168.127.254
    else
        run -0 rdshell getent hosts host.docker.internal
        read -r host_ip _ <<<"${output}"
    fi

    # shellcheck disable=SC2016 # awk fields, not shell variables
    run ctrctl run --rm --add-host=host.docker.internal:host-gateway "$IMAGE_BUSYBOX" \
        awk '$2 == "host.docker.internal" {print $1}' /etc/hosts
    assert_success
    assert_output "$host_ip"
}

@test 'host-gateway reaches a service on the host loopback' {
    if ! using_docker; then
        skip "This test requires Moby"
    fi

    # The listener runs on the host. On Windows, BATS runs in a WSL distro,
    # and WSL forwards the distro's loopback listeners to Windows' 127.0.0.1.
    # Rancher Desktop's host-switch sends container traffic for
    # host.docker.internal to that same address. Nothing in the VM listens on
    # this port, so if host-gateway pointed at Docker's bridge address inside
    # the VM, the VM would refuse the connection.
    token="host-gateway-${RANDOM}"
    printf -v response 'HTTP/1.0 200 OK\r\nContent-Length: %d\r\n\r\n%s' "${#token}" "${token}"
    nc -l 127.0.0.1 8091 <<<"${response}" >/dev/null 3>&- 4>&- &
    try --max 9 --delay 10 ctrctl run --rm --add-host=host.docker.internal:host-gateway \
        "${IMAGE_BUSYBOX}" wget -q -O - http://host.docker.internal:8091
    assert_success
    assert_output "${token}"
}
