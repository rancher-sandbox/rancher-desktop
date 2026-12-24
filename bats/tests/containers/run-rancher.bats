# bats file_tags=opensuse

load '../helpers/load'
RD_FILE_RAMDISK_SIZE=12 # We need more disk to run the Rancher image.

@test 'factory reset' {
    factory_reset
}

@test 'start container engine' {
    start_container_engine
    wait_for_container_engine
}

@test 'run rancher' {
    local rancher_image
    rancher_image="rancher/rancher:$(rancher_image_tag)"

    ctrctl pull --quiet "$rancher_image"
    ctrctl run --privileged -d --restart=no -p 8080:80 -p 8443:443 --name rancher "$rancher_image"
}

@test 'verify rancher' {
    # Rancher answers with a 503 until it is ready, and without `--fail`, curl
    # counts that as a success.
    run try --max 30 --delay 10 curl --insecure --silent --show-error --fail "https://localhost:8443/dashboard/auth/login"
    assert_success
    assert_output --partial 'src="/dashboard/'
    run ctrctl logs rancher
    assert_success
    assert_output --partial "Bootstrap Password:"
}
