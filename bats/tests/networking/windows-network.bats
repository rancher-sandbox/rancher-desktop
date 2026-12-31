load '../helpers/load'

# Replaces the manual QASE cases RD-72 and RD-163, which check the network of the
# rancher-desktop WSL distro. Steps without a test in this file:
# - RD-72: check that a small answer arrives over UDP.
# - RD-163: enter the proxy's address in the Preferences window.
#
# Run this file with administrator rights, because it edits the Windows hosts
# file. The upstream proxy needs Node.js on Windows.

# Outside local_setup, because local_teardown_file uses it.
LARGE_ANSWER_NAME=large-answer.rd-qase.test

local_setup_file() {
    skip_on_unix "The rancher-desktop WSL distro exists only on Windows."
}

local_setup() {
    # 40 records need more than 512 bytes, the limit for DNS over UDP without
    # EDNS. Don't use more than 48, because musl drops the rest.
    ADDRESS_COUNT=40
    PROXY_LOG="$BATS_FILE_TMPDIR/proxy.log"
    PROXY_PID_FILE="$BATS_FILE_TMPDIR/proxy-pid"
}

local_teardown_file() {
    if is_unix; then
        return
    fi
    local pid_file="$BATS_FILE_TMPDIR/proxy-pid"
    if [[ -s $pid_file ]]; then
        taskkill.exe /F /PID "$(cat "$pid_file")" || comment "Could not stop the proxy"
    fi
    set_large_answer 0 || comment "Could not clean up the Windows hosts file"
}

# Let the Windows hosts file define <count> addresses for LARGE_ANSWER_NAME.
set_large_answer() { # <count>
    local hosts_file="$SYSTEMROOT/System32/drivers/etc/hosts"
    local contents
    contents=$(awk -v name="$LARGE_ANSWER_NAME" '!index($0, name)' "$hosts_file") || return 1
    local i
    for ((i = 1; i <= $1; i++)); do
        contents+=$'\n'"192.0.2.$i $LARGE_ANSWER_NAME"
    done
    create_file "$hosts_file" <<<"$contents"
}

# Check that the output of the last `run` has every address of the large answer.
assert_output_has_all_addresses() {
    assert_output
    run -0 grep --only-matching --extended-regexp '192\.0\.2\.[0-9]+' <<<"$output"
    assert_output
    run -0 sort --unique <<<"$output"
    assert_equal "${#lines[@]}" "$ADDRESS_COUNT"
}

assert_host_resolves_all_addresses() {
    # End the name with a dot, as host-switch.exe does when it looks up a name.
    run -0 powershell.exe -NoProfile -NonInteractive -Command \
        "[Net.Dns]::GetHostAddresses('$LARGE_ANSWER_NAME.').IPAddressToString"
    assert_output_has_all_addresses
}

vm_curl() {
    rdshell curl --silent --show-error --max-time 30 --output /dev/null "$@"
}

# Change the proxy settings. The API call returns after the backend has restarted
# the proxy service in the VM.
update_proxy() { # <JSON object>
    run -0 get_setting .version
    assert_output
    rdctl api settings -X PUT --input - <<EOF
{ "version": $output, "experimental": { "virtualMachine": { "proxy": $1 } } }
EOF
    wait_for_service_status moproxy started
}

set_noproxy() { # <entry>
    # 192.168.0.0/16 is one of the default entries. It contains the VM's own network.
    update_proxy "{ \"noproxy\": [\"192.168.0.0/16\", \"$1\"] }"
}

clear_proxy_log() {
    : >"$PROXY_LOG"
}

assert_proxied() { # <host>:<port>
    run -0 cat "$PROXY_LOG"
    assert_line "CONNECT $1"
}

wait_for_proxied() { # <host>:<port>
    try --max 10 --delay 1 assert_proxied "$1"
}

@test 'factory reset' {
    factory_reset
}

@test 'start the container engine' {
    start_container_engine
    wait_for_container_engine
    # The backend applies changed proxy settings only once it has started.
    wait_for_backend
}

@test 'the host resolves a name with many addresses' {
    set_large_answer "$ADDRESS_COUNT"
    try --max 10 --delay 1 assert_host_resolves_all_addresses
}

# https://app.qase.io/case/RD-72
@test 'the VM gets the complete large DNS answer' {
    # The addresses don't belong to a server, but curl prints all of them before
    # it tries to connect.
    run rdshell curl --silent --verbose --max-time 5 "http://$LARGE_ANSWER_NAME"
    assert_failure
    assert_output_has_all_addresses
}

# https://app.qase.io/case/RD-72
@test 'a musl container gets the complete large DNS answer' {
    # musl doesn't use EDNS, so it has to repeat the query over TCP.
    ctrctl pull --quiet "$IMAGE_ALPINE"
    run -0 ctrctl run --rm "$IMAGE_ALPINE" getent ahostsv4 "$LARGE_ANSWER_NAME"
    assert_output_has_all_addresses
}

@test 'start a proxy on the host and configure it' {
    command -v node.exe || fail "The proxy needs Node.js on Windows"
    # Append to the log, so that clear_proxy_log can empty it while the proxy runs.
    node.exe "$(wslpath -w "$PATH_BATS_ROOT/tests/networking/connect-proxy.mjs")" \
        </dev/null >>"$PROXY_LOG" 2>&1 3>&- 4>&- &

    run -0 try --max 30 --delay 1 grep '^listening ' "$PROXY_LOG"
    assert_output
    read -r _ pid port <<<"$output"
    echo "$pid" >"$PROXY_PID_FILE"

    # The VM reaches the host's 127.0.0.1 through this name.
    update_proxy "{ \"enabled\": true, \"address\": \"host.rancher-desktop.internal\", \"port\": $port }"
}

# https://app.qase.io/case/RD-163
@test 'HTTP and HTTPS requests from the VM go through the proxy' {
    # The CONNECT request has the IP address for HTTP, but the host name for HTTPS.
    run -0 vm_curl --write-out '%{remote_ip}' http://github.com
    assert_output
    wait_for_proxied "$output:80"

    vm_curl https://github.com
    wait_for_proxied github.com:443
}

# https://app.qase.io/case/RD-163
@test 'an image pull goes through the proxy' {
    registry="registry-1.docker.io"
    if using_ghcr_images; then
        registry="ghcr.io"
    fi
    clear_proxy_log
    ctrctl pull --quiet "$IMAGE_BUSYBOX"
    wait_for_proxied "$registry:443"
}

# https://app.qase.io/case/RD-163
@test 'requests to a noproxy address bypass the proxy' {
    run -0 vm_curl --write-out '%{remote_ip}' http://github.com
    assert_output
    address=$output
    wait_for_proxied "$address:80"

    set_noproxy "$address"
    clear_proxy_log
    vm_curl --resolve "github.com:80:$address" http://github.com
    # Once the log has this second request, it would have the first one too, if that
    # had gone through the proxy.
    vm_curl https://ghcr.io
    wait_for_proxied ghcr.io:443
    run -0 cat "$PROXY_LOG"
    refute_line "CONNECT $address:80"
}

# https://app.qase.io/case/RD-163
@test 'requests to a noproxy domain bypass the proxy' {
    set_noproxy github.com
    clear_proxy_log
    # Known bug: moproxy's direct connection comes back to moproxy, until the request
    # times out. When this fails because the bug is fixed, delete everything from
    # here to the skip, and call vm_curl without run.
    run vm_curl https://github.com
    assert_failure
    assert_output --partial "Connection timed out"
    skip "moproxy can't connect directly to a noproxy domain"

    # Once the log has this second request, it would have the first one too, if that
    # had gone through the proxy.
    vm_curl https://ghcr.io
    wait_for_proxied ghcr.io:443
    run -0 cat "$PROXY_LOG"
    refute_line "CONNECT github.com:443"
}
