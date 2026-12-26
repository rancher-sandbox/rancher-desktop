# A local registry that requires a login. Both engines use plain HTTP for a
# registry on localhost, so it doesn't need a certificate.
REGISTRY_PORT=5050
REGISTRY="localhost:$REGISTRY_PORT"

assert_registry_requires_login() {
    run -0 rdshell curl --silent --show-error "http://$REGISTRY/v2/"
    assert_output --partial "authentication required"
}

# The user name is "user", and the password is "password".
start_registry() { # [<option for ctrctl run>...]
    # The registry only accepts bcrypt hashes.
    # shellcheck disable=SC2016 # The `$` characters are literals.
    local htpasswd='user:$2y$05$pd/kWjYSW9x48yaPQgrl.eLn02DdMPyoYPUy/yac601k6w.okKgmG'

    ctrctl pull --quiet "$IMAGE_REGISTRY"
    ctrctl run --detach --name registry "$@" \
        --publish "$REGISTRY_PORT:$REGISTRY_PORT" \
        --env "REGISTRY_HTTP_ADDR=0.0.0.0:$REGISTRY_PORT" \
        --env REGISTRY_AUTH=htpasswd \
        --env REGISTRY_AUTH_HTPASSWD_PATH=/htpasswd \
        --env REGISTRY_AUTH_HTPASSWD_REALM=bats \
        --env "HTPASSWD=$htpasswd" \
        --entrypoint sh \
        "$IMAGE_REGISTRY" \
        -c 'printenv HTPASSWD >/htpasswd; exec registry serve /etc/docker/registry/config.yml'
    try --max 20 --delay 3 assert_registry_requires_login
}
