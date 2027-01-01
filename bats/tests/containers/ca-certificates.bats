load '../helpers/load'

@test 'factory reset' {
    factory_reset
}

@test 'start container engine' {
    start_container_engine
    wait_for_container_engine
}

@test 'add 300 certificates with one subject and a hash link to each' {
    rdsudo apk add openssl
    # shellcheck disable=SC2016 # the guest shell expands these, not this one
    rdsudo sh -c '
        set -o errexit
        cd /usr/local/share/ca-certificates
        openssl ecparam -name prime256v1 -genkey -noout -out /tmp/shared-subject.key
        for i in $(seq 0 299); do
            openssl req -x509 -new -key /tmp/shared-subject.key -subj "/CN=Shared Subject CA" \
                -days 2 -set_serial $((i + 1)) -out shared-subject-$i.crt
        done
        rm /tmp/shared-subject.key
        update-ca-certificates
        hash=$(openssl x509 -noout -subject_hash -in shared-subject-0.crt)
        for i in $(seq 0 299); do
            ln -sf ca-cert-shared-subject-$i.pem /etc/ssl/certs/$hash.$i
        done
    '
    # Alpine's c_rehash crashes on these links, so the restart below fails unless
    # Rancher Desktop deletes them.
    run rdsudo update-ca-certificates
    assert_failure
    assert_output --partial 'certhash: exit status 132'
}

@test 'restart with the stale hash links' {
    # Rancher Desktop deletes only symlinks from /etc/ssl/certs, so a regular
    # file with a hash name is still there after the restart.
    rdsudo touch /etc/ssl/certs/00000000.0
    rdctl shutdown
    launch_the_application
    wait_for_container_engine
    rdshell test -f /etc/ssl/certs/00000000.0
}
