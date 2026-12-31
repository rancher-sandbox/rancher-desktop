load '../helpers/load'

# Replaces the manual QASE case RD-88, which pulls an image from a private
# registry behind a VPN, with the VPN's CA in the host's trust store. The test-vpn
# program runs both ends of a WireGuard VPN on this machine. Its server end has a
# DNS server and the registry, and the host only reaches them while the VPN is up.
#
# The tests need sudo on Linux and macOS, and a terminal with administrator rights
# on Windows.

# These match the values in test-vpn/vpn.go and test-vpn/services.go.
VPN_NAME=registry.rdvpn.test
VPN_CA_NAME="test-vpn CA"
VPN_SERVER=10.213.77.1
VPN_CLIENT=10.213.77.2
VPN_REPOSITORY="test"

# Outside local_setup, because local_setup_file and local_teardown_file use them.
TEST_VPN_SOURCE="$PATH_BATS_ROOT/tests/networking/test-vpn"
LINUX_CA_FILE=/usr/local/share/ca-certificates/test-vpn.crt
MACOS_KEYCHAIN=/Library/Keychains/System.keychain

local_setup_file() {
    assert_test_vpn_is_built
    if is_linux && ! command -v p11tool; then
        fail "Rancher Desktop needs p11tool to read the host's trust store; install the gnutls-bin package"
    fi

    if is_windows; then
        # cmd.exe runs the daemon in this directory, and it can't use a directory
        # in the WSL distro as its working directory.
        VPN_DIR=$(mktemp -d "$(wslpath_from_win32_env TEMP)/test-vpn.XXXXXX")
        cp "$TEST_VPN_SOURCE/wintun.dll" "$VPN_DIR"
    else
        VPN_DIR=$(mktemp -d "$BATS_FILE_TMPDIR/test-vpn.XXXXXX")
    fi
    export VPN_DIR
    cp "$TEST_VPN_SOURCE/test-vpn$EXE" "$VPN_DIR"

    # An aborted run can leave its daemon and its CA behind.
    run vpnctl stop
    assert_nothing
    distrust_ca

    start_daemon
    if ! try --max 30 --delay 1 vpnctl nonce; then
        cat "$VPN_DIR/daemon.log" || :
        fail "The test-vpn daemon does not answer"
    fi
    trust_ca
}

local_teardown_file() {
    # The setup can fail at any point, so continue after each error.
    if [[ -z ${VPN_DIR:-} ]]; then
        return
    fi
    vpnctl stop || comment "Could not stop the test-vpn daemon"
    distrust_ca || comment "Could not remove the test-vpn CA from the trust store"

    local log="$PATH_BATS_LOGS/$RD_TEST_FILENAME-daemon.log"
    mkdir -p "$(dirname "$log")" || :
    cp "$VPN_DIR/daemon.log" "$log" || comment "Could not save the log of the test-vpn daemon"

    if is_windows; then
        # Windows can't delete the program while the daemon is still exiting.
        try --max 5 --delay 1 rm -rf "${VPN_DIR:?}" || :
    fi
}

assert_test_vpn_is_built() {
    if [[ ! -e $TEST_VPN_SOURCE/test-vpn$EXE ]]; then
        fail "test-vpn$EXE is missing. Build command: GOWORK=off GOOS=$OS go build -C '$TEST_VPN_SOURCE' ."
    fi
    if is_windows && [[ ! -e $TEST_VPN_SOURCE/wintun.dll ]]; then
        fail "wintun.dll is missing; copy it from https://www.wintun.net to '$TEST_VPN_SOURCE'"
    fi
}

vpnctl() {
    "$VPN_DIR/test-vpn$EXE" ctl "$@" | no_cr
}

start_daemon() {
    if is_windows; then
        # WMI starts the daemon outside the process tree of this WSL session, so
        # it doesn't hold any of the session's files open. The relative paths
        # avoid nested quotes.
        powershell.exe -NoProfile -NonInteractive -Command \
            "\$command = 'cmd.exe /d /c .\\test-vpn.exe serve --dir . > daemon.log 2>&1'; \
             \$result = ([wmiclass]'Win32_Process').Create(\$command, '$(host_path "$VPN_DIR")', \$null); \
             exit \$result.ReturnValue"
        return
    fi

    # Ask for the password here, because the daemon runs in the background.
    sudo true
    (
        # bats waits until every process has closed the files inherited from it.
        for fd in /dev/fd/*; do
            fd=${fd##*/}
            if ((fd > 2)); then
                exec {fd}>&-
            fi
        done
        # shellcheck disable=SC2024 # The log belongs to the current user.
        exec sudo --non-interactive nohup "$VPN_DIR/test-vpn" serve --dir "$VPN_DIR" \
            </dev/null >"$VPN_DIR/daemon.log" 2>&1
    ) &
}

# macOS can show a dialog and wait for an answer. CI can't answer it, so the
# timeout ends the command.
sudo_security() {
    sudo "$(command -v timeout)" 60 security "$@"
}

trust_ca() {
    if is_windows; then
        certutil.exe -addstore Root "$(host_path "$VPN_DIR/ca.crt")"
    elif is_macos; then
        sudo_security add-trusted-cert -d -r trustRoot -k "$MACOS_KEYCHAIN" "$VPN_DIR/ca.crt"
    else
        sudo cp "$VPN_DIR/ca.crt" "$LINUX_CA_FILE"
        sudo update-ca-certificates
    fi
}

# Remove the CA of this run and those of earlier runs, since each run has its own.
distrust_ca() {
    if is_linux; then
        sudo rm -f "$LINUX_CA_FILE"
        sudo update-ca-certificates --fresh
        return
    fi
    if is_windows; then
        # This doesn't use the Cert: drive. If PowerShell 7 (pwsh) started the
        # tests, Windows PowerShell inherits its PSModulePath. It then can't load
        # the module that provides the drive, so the drive is missing.
        powershell.exe -NoProfile -NonInteractive -Command \
            "\$ErrorActionPreference = 'Stop'; \
             \$store = [Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine'); \
             \$store.Open('ReadWrite'); \
             foreach (\$ca in \$store.Certificates) { \
                 if (\$ca.Subject -eq 'CN=$VPN_CA_NAME') { \$store.Remove(\$ca) } \
             }"
        return
    fi

    local ca_file="$BATS_FILE_TMPDIR/distrust-ca.crt"
    local hash
    while security find-certificate -c "$VPN_CA_NAME" -p "$MACOS_KEYCHAIN" >"$ca_file"; do
        hash=$(openssl x509 -noout -fingerprint -sha1 -in "$ca_file") || return 1
        hash=${hash#*=}
        hash=${hash//:/}
        # delete-certificate deletes from the system's keychain, so don't run it
        # with a malformed hash.
        [[ $hash =~ ^[0-9A-F]{40}$ ]] || return 1
        # delete-certificate doesn't delete the trust setting, so remove that first.
        # If it is the last admin trust setting, macOS asks for a password in a
        # dialog. CI can't answer the dialog, but it doesn't reuse the machine, so
        # the setting can stay there.
        # An aborted cleanup can leave a certificate without a trust setting, so
        # continue after an error.
        if [[ -z ${CI:-} ]]; then
            sudo_security remove-trusted-cert -d "$ca_file" ||
                comment "Could not remove the trust setting of the test-vpn CA"
        fi
        sudo_security delete-certificate -Z "$hash" "$MACOS_KEYCHAIN" || return 1
    done
}

# Each request names its origin, so that the server's log tells the requests apart.
nonce_url() { # <origin>
    echo "https://$VPN_NAME/nonce?from=$1"
}

vm_curl() {
    rdshell curl --silent --show-error --max-time 20 "$@"
}

# The nonce is a random token, so it proves that the VPN's server has answered.
assert_fetches_nonce() { # <command>...
    run -0 vpnctl nonce
    assert_output
    local nonce=$output
    run -0 "$@"
    assert_output --partial "$nonce"
}

assert_vm_cannot_fetch() { # <curl argument>...
    run vm_curl --max-time 5 "$@"
    assert_failure
    # curl can't resolve the name (6), can't connect (7), or times out (28).
    assert_output --regexp 'curl: \((6|7|28)\)'
}

# Read PEM certificates from stdin and print the fingerprint of each.
list_fingerprints() {
    local line
    local pem=
    while IFS= read -r line; do
        pem+=$line$'\n'
        if [[ $line == "-----END CERTIFICATE-----" ]]; then
            openssl x509 -noout -fingerprint -sha256 <<<"$pem" || echo "cannot parse a certificate"
            pem=
        fi
    done
}

@test 'factory reset' {
    factory_reset
}

@test 'start the container engine with the VPN down' {
    start_container_engine
    wait_for_container_engine
}

# https://app.qase.io/case/RD-88
@test "the VM has the CA from the host's trust store" {
    run -0 list_fingerprints <"$VPN_DIR/ca.crt"
    assert_output
    fingerprint=$output
    # Unlike cat, grep adds a newline to a file that doesn't end in one, so each
    # certificate starts on its own line.
    run -0 rdsudo sh -c 'grep -h . /usr/local/share/ca-certificates/rd-*.crt'
    assert_output
    certificates=$output
    run -0 list_fingerprints <<<"$certificates"
    assert_line "$fingerprint"
}

@test 'the pull fails while the VPN is down' {
    run ctrctl pull "$VPN_NAME/$VPN_REPOSITORY"
    assert_failure
    assert_output --partial "lookup $VPN_NAME"
}

@test 'connect the VPN' {
    vpnctl up
    # The host's resolver can take a moment to notice the VPN. curl needs
    # --insecure on Windows, where it refuses a certificate when it can't check
    # for revocation.
    assert_fetches_nonce try --no-scale --max 10 --delay 2 \
        curl --silent --show-error --max-time 10 --insecure "$(nonce_url host)"
}

# https://app.qase.io/case/RD-88
@test 'the pull succeeds while the VPN is up' {
    ctrctl pull "$VPN_NAME/$VPN_REPOSITORY"
}

@test 'the VM reaches the server by address' {
    assert_fetches_nonce vm_curl --resolve "$VPN_NAME:443:$VPN_SERVER" "$(nonce_url vm-address)"
}

@test 'the VM reaches the server by name' {
    assert_fetches_nonce vm_curl "$(nonce_url vm-name)"
}

# The containers don't have the CA, so their requests skip the certificate check.
@test 'a glibc container reaches the server by name' {
    ctrctl pull --quiet "$IMAGE_NGINX"
    assert_fetches_nonce ctrctl run --rm "$IMAGE_NGINX" \
        curl --silent --show-error --max-time 20 --insecure "$(nonce_url glibc)"
}

@test 'a musl container reaches the server by name' {
    # With VZ, the lookup of an IPv6 address gets NXDOMAIN, although the VPN's DNS
    # server doesn't send that. musl then ignores the IPv4 address. Remove this
    # skip, and the condition in the next test, once Rancher Desktop has the fix for
    # https://github.com/rancher-sandbox/rancher-desktop/issues/11351
    if using_vz_emulation; then
        skip "musl can't resolve names from a split DNS server on macOS with VZ"
    fi
    ctrctl pull --quiet "$IMAGE_ALPINE"
    assert_fetches_nonce ctrctl run --rm "$IMAGE_ALPINE" \
        wget -q -O - -T 20 --no-check-certificate "$(nonce_url musl)"
}

@test "the requests came from the VPN client's address" {
    requests=(
        "/v2/$VPN_REPOSITORY/manifests/latest"
        "/nonce?from=vm-address"
        "/nonce?from=vm-name"
        "/nonce?from=glibc"
    )
    if ! using_vz_emulation; then
        requests+=("/nonce?from=musl")
    fi
    run -0 vpnctl log
    assert_output
    for request in "${requests[@]}"; do
        assert_output --partial "$request from $VPN_CLIENT:"
    done
}

@test 'the VM cannot reach the server after the VPN disconnects' {
    vpnctl down
    assert_vm_cannot_fetch --resolve "$VPN_NAME:443:$VPN_SERVER" "$(nonce_url down-address)"
    assert_vm_cannot_fetch "$(nonce_url down-name)"
}
