use super::*;
use serde_json::json;

const APP: &str = "example.greeting";
const INSTALLATION: &str = "test-greeting";
const FIRST: &str = "host-one";
const SECOND: &str = "host-two";
const FIRST_UUID: &str = "27aba898-1569-40d1-82e5-2adc3922d59d";
const SECOND_UUID: &str = "53c4ea86-dfd9-45b1-9862-1c8808c80d03";

fn access(resource: bool, results: bool) -> Access {
    let capability = json!({"id":"proxy.hosts.read.v1","scope":"proxyHosts"});
    let mut access = json!({"permissionKey":"read"});
    if resource {
        access["resource"] = json!({"capability":capability,"resourceIdField":"hostId"});
    }
    if results {
        access["results"] =
            json!({"capability":capability,"listField":"hosts","resourceIdField":"hostId"});
    }
    serde_json::from_value(access).unwrap()
}

fn grant(id: &str, scope: &str, resource: &str, permission: Option<&str>) -> Grant {
    Grant {
        capability: Capability {
            id: id.into(),
            scope: scope.into(),
        },
        resource_id: resource.into(),
        allow_service: false,
        permission_key: permission.map(str::to_owned),
    }
}

#[test]
fn scoped_capabilities_use_their_own_platform_permission_and_declared_provider_profile() {
    for (capability, scope, resource, required) in [
        (
            "proxy.hosts.manage-owned.v1",
            "ownedProxyHosts",
            FIRST,
            "proxy_hosts.update",
        ),
        (
            "notifications.publish.v1",
            "installation",
            INSTALLATION,
            "notifications.manage",
        ),
        (
            "notifications.incidents.manage.v1",
            "installation",
            INSTALLATION,
            "notifications.manage",
        ),
        (
            "docker.inventory.observe.v1",
            "dockerConnections",
            "platform-docker",
            "docker_discovery.view",
        ),
        (
            "dns.challenge.manage.v1",
            "dnsZones",
            "primary",
            "dns_connections.manage",
        ),
        (
            "access.logs.read.v1",
            PROXY_HOSTS,
            FIRST,
            "proxy-access-logs:view",
        ),
        (
            "security.enforcement.contribute.v1",
            "ownedEngineResources",
            "policy",
            "crowdsec.update",
        ),
        (
            "app.provider.register",
            "providerProfiles",
            "dns",
            "app.access",
        ),
    ] {
        let grants = [grant(capability, scope, resource, None)];
        let declared = [capability.to_owned()];
        assert!(valid_declared_grant(
            &grants[0],
            INSTALLATION,
            &declared,
            &["dns".into()],
            &[]
        ));
        let subject = Subject {
            app_id: "fixture.ui",
            owner: false,
            platform_permissions: &[],
            app_permissions: &[],
            grants: &grants,
        };
        assert!(!subject.resource_authorized(&grants[0].capability, resource));
        let allowed = Subject {
            platform_permissions: &[required.into()],
            ..subject
        };
        assert!(
            allowed.resource_authorized(&grants[0].capability, resource),
            "{capability}"
        );
    }
    let supported = grant("app.provider.register", "providerProfiles", "dns", None);
    assert!(!valid_declared_grant(
        &supported,
        INSTALLATION,
        &[],
        &["oidc".into()],
        &[]
    ));
    let unknown = grant("app.provider.register", "providerProfiles", "custom", None);
    assert!(!valid_declared_grant(
        &unknown,
        INSTALLATION,
        &[],
        &["custom".into()],
        &[]
    ));
    let other_connection = grant(
        "docker.inventory.observe.v1",
        "dockerConnections",
        "other-connection",
        None,
    );
    assert!(!valid_declared_grant(
        &other_connection,
        INSTALLATION,
        &["docker.inventory.observe.v1".into()],
        &[],
        &[]
    ));
}

#[test]
fn grants_without_platform_permissions_require_an_explicit_app_key_even_for_owners() {
    for (capability, scope) in [
        ("engine.contributions.submit.v1", "ownedEngineResources"),
        ("identity.provider.register.v1", "identityProviders"),
        ("app.secret.read", "secretReferences"),
    ] {
        let declared = [capability.to_owned()];
        for key in [None, Some("read")] {
            let grants = [grant(capability, scope, "fixture", key)];
            assert!(valid_declared_grant(
                &grants[0],
                INSTALLATION,
                &declared,
                &[],
                &["read".into()]
            ));
            let owner = Subject {
                app_id: "fixture.ui",
                owner: true,
                platform_permissions: &[],
                app_permissions: &[],
                grants: &grants,
            };
            assert!(!owner.resource_authorized(&grants[0].capability, "fixture"));
            let delegated = Subject {
                app_permissions: &["app:fixture.ui:read".into()],
                ..owner
            };
            assert_eq!(
                delegated.resource_authorized(&grants[0].capability, "fixture"),
                key.is_some()
            );
        }
    }
}

#[test]
fn operation_requires_the_same_apps_key_before_considering_the_resource() {
    let permissions = vec!["app:other.greeting:read".to_owned()];
    let unrestricted = grant("proxy.hosts.read.v1", ALL_PROXY_HOSTS, ALL_HOSTS, None);
    let subject = Subject {
        app_id: APP,
        owner: true,
        platform_permissions: &[],
        app_permissions: &permissions,
        grants: &[unrestricted],
    };
    assert_eq!(
        subject.authorize(&access(true, false), &json!({"hostId":FIRST}), None, false),
        Err(AuthorizationError::Forbidden)
    );
}

#[test]
fn resource_checks_distinguish_malformed_selectors_and_unauthorized_hosts() {
    let grants = [grant(
        "proxy.hosts.read.v1",
        PROXY_HOSTS,
        FIRST,
        Some("read"),
    )];
    let app_permissions = vec![format!("app:{APP}:read")];
    let platform_permissions = vec!["proxy_hosts.view".into()];
    let subject = Subject {
        app_id: APP,
        owner: false,
        platform_permissions: &platform_permissions,
        app_permissions: &app_permissions,
        grants: &grants,
    };
    let access = access(true, false);
    assert_eq!(
        subject.authorize(&access, &json!({"hostId":FIRST}), None, false),
        Ok(None)
    );
    assert_eq!(
        subject.authorize(&access, &json!({"hostId":SECOND}), None, false),
        Err(AuthorizationError::Forbidden)
    );
    assert_eq!(
        subject.authorize(&access, &json!({"hostId":"invalid host"}), None, false),
        Err(AuthorizationError::Invalid)
    );
    let without_view = Subject {
        platform_permissions: &[],
        ..subject
    };
    assert_eq!(
        without_view.authorize(&access, &json!({"hostId":FIRST}), None, false),
        Err(AuthorizationError::Forbidden)
    );
}

#[test]
fn post_call_rechecks_scope_and_filters_only_the_declared_result_list() {
    let before = [grant(
        "proxy.hosts.read.v1",
        ALL_PROXY_HOSTS,
        ALL_HOSTS,
        None,
    )];
    let after = [grant("proxy.hosts.read.v1", PROXY_HOSTS, SECOND, None)];
    let permissions = vec![format!("app:{APP}:read")];
    let pre = Subject {
        app_id: APP,
        owner: true,
        platform_permissions: &[],
        app_permissions: &permissions,
        grants: &before,
    };
    let post = Subject {
        grants: &after,
        ..pre
    };
    assert_eq!(
        pre.authorize(&access(true, true), &json!({"hostId":FIRST}), None, false),
        Ok(None)
    );
    let result = json!({"hosts":[{"hostId":FIRST},{"hostId":SECOND},{}],"nextCursor":"page_2"});
    assert_eq!(
        post.authorize(
            &access(true, true),
            &json!({"hostId":FIRST}),
            Some(result.clone()),
            false,
        ),
        Err(AuthorizationError::Forbidden)
    );
    assert_eq!(
        post.authorize(&access(false, true), &json!({}), Some(result), false),
        Ok(Some(
            json!({"hosts":[{"hostId":SECOND}],"nextCursor":"page_2"})
        ))
    );
    for bad in [
        json!({"hosts":[],"nextCursor":{"unexpected":"value"}}),
        json!({"hosts":[],"nextCursor":"x".repeat(MAX_APP_CURSOR_LENGTH + 1)}),
        json!({"hosts":[],"count":1}),
        json!({"hosts":{}}),
        json!({}),
    ] {
        assert_eq!(
            post.authorize(&access(false, true), &json!({}), Some(bad), false),
            Err(AuthorizationError::Invalid)
        );
    }
    assert_eq!(
        post.authorize(
            &access(false, true),
            &json!({}),
            Some(json!({"hosts":[],"nextCursor":null})),
            false,
        ),
        Ok(Some(json!({"hosts":[],"nextCursor":null})))
    );
}

#[test]
fn unrecognized_mis_scoped_or_undeclared_grants_are_excluded() {
    let capabilities = vec!["proxy.hosts.read.v1".into(), "access.logs.read.v1".into()];
    let permissions = vec!["read".into()];
    let valid =
        |grant: &Grant| valid_declared_grant(grant, INSTALLATION, &capabilities, &[], &permissions);
    assert!(valid(&grant(
        "proxy.hosts.read.v1",
        ALL_PROXY_HOSTS,
        ALL_HOSTS,
        Some("read")
    )));
    assert!(valid(&grant(
        "app.audit.record",
        "installation",
        INSTALLATION,
        None
    )));
    assert!(!valid(&grant(
        "proxy.hosts.read.v1",
        ALL_PROXY_HOSTS,
        FIRST,
        None
    )));
    assert!(!valid(&grant(
        "access.logs.read.v1",
        ALL_PROXY_HOSTS,
        ALL_HOSTS,
        None
    )));
    assert!(!valid(&grant(
        "proxy.hosts.read.v1",
        PROXY_HOSTS,
        FIRST,
        Some("undeclared")
    )));
    assert!(!valid(&grant(
        "diagnostics.upstream.probe.v1",
        PROXY_HOSTS,
        FIRST,
        None
    )));
    assert!(!valid(&grant(
        "app.audit.record",
        "installation",
        "different",
        None
    )));
    assert!(!valid(&grant("unknown", PROXY_HOSTS, FIRST, None)));
}

#[test]
fn malformed_pending_rows_do_not_widen_a_permission_key_to_null() {
    let mut row = json!({
        "capabilityId":"proxy.hosts.read.v1","scope":"proxyHosts",
        "resourceId":FIRST,"allowService":false,"permissionKey":null
    });
    assert_eq!(
        decode_pending_grant(row.clone()).unwrap().permission_key,
        None
    );
    row["permissionKey"] = json!("read");
    assert_eq!(
        decode_pending_grant(row.clone())
            .unwrap()
            .permission_key
            .as_deref(),
        Some("read")
    );
    row["permissionKey"] = json!({"key":"read"});
    assert!(decode_pending_grant(row.clone()).is_none());
    row.as_object_mut().unwrap().remove("permissionKey");
    assert!(decode_pending_grant(row).is_none());
}

fn host_table_policy() -> Value {
    json!({
        "permissionKey":"read",
        "results":{
            "capability":{"id":"proxy.hosts.read.v1","scope":"proxyHosts"},
            "listField":"cells",
            "resourceIdField":"proxyHostId"
        }
    })
}

#[test]
fn host_table_operations_require_an_exact_batch_policy() {
    let decode = |value| serde_json::from_value::<Access>(value).unwrap();
    let policy = host_table_policy();
    assert!(decode(policy.clone()).is_host_table_operation());
    for (field, invalid) in [("listField", "hosts"), ("resourceIdField", "hostId")] {
        let mut policy = policy.clone();
        policy["results"][field] = json!(invalid);
        assert!(!decode(policy).is_host_table_operation());
    }
    for (field, invalid) in [
        ("id", "diagnostics.upstream.probe.v1"),
        ("scope", "allProxyHosts"),
    ] {
        let mut policy = policy.clone();
        policy["results"]["capability"][field] = json!(invalid);
        assert!(!decode(policy).is_host_table_operation());
    }
    let mut scoped = policy;
    scoped["resource"] = json!({
        "capability":{"id":"proxy.hosts.read.v1","scope":"proxyHosts"},
        "resourceIdField":"hostId"
    });
    assert!(!decode(scoped).is_host_table_operation());
    assert!(!decode(json!({"permissionKey":"read"})).is_host_table_operation());
}

#[test]
fn host_table_checks_requested_hosts_and_filters_the_result_against_current_grants() {
    let access = serde_json::from_value(host_table_policy()).unwrap();
    let app_permissions = [format!("app:{APP}:read")];
    let platform_permissions = ["proxy_hosts.view".into()];
    let grants = [
        grant("proxy.hosts.read.v1", PROXY_HOSTS, FIRST_UUID, Some("read")),
        grant("proxy.hosts.read.v1", PROXY_HOSTS, SECOND_UUID, None),
        grant(
            "diagnostics.upstream.probe.v1",
            PROXY_HOSTS,
            SECOND_UUID,
            None,
        ),
    ];
    let subject = Subject {
        app_id: APP,
        owner: false,
        platform_permissions: &platform_permissions,
        app_permissions: &app_permissions,
        grants: &grants,
    };
    let requested = json!({"proxyHostIds":[FIRST_UUID, SECOND_UUID]});
    assert_eq!(subject.authorize(&access, &requested, None, true), Ok(None));

    let with_revocation = Subject {
        grants: &[grants[0].clone(), grants[2].clone()],
        ..subject
    };
    assert_eq!(
        with_revocation.authorize(&access, &requested, None, true),
        Err(AuthorizationError::Forbidden)
    );
    let result = json!({"cells":[{"proxyHostId":FIRST_UUID},{"proxyHostId":SECOND_UUID}]});
    assert_eq!(
        with_revocation.authorize(&access, &requested, Some(result.clone()), true),
        Ok(Some(json!({"cells":[{"proxyHostId":FIRST_UUID}]})))
    );
    assert_eq!(
        with_revocation.authorize(&access, &requested, None, false),
        Ok(None)
    );
}

#[test]
fn host_table_requires_a_nonempty_bounded_list_of_unique_canonical_uuids() {
    let access = serde_json::from_value(host_table_policy()).unwrap();
    let permissions = [format!("app:{APP}:read")];
    let grants = [grant(
        "proxy.hosts.read.v1",
        ALL_PROXY_HOSTS,
        ALL_HOSTS,
        None,
    )];
    let owner = Subject {
        app_id: APP,
        owner: true,
        platform_permissions: &[],
        app_permissions: &permissions,
        grants: &grants,
    };
    let ids = (0..=MAX_HOST_TABLE_IDS)
        .map(|index| format!("27aba898-1569-40d1-82e5-{index:012x}"))
        .collect::<Vec<_>>();
    for malformed in [
        json!({}),
        json!({"proxyHostIds":FIRST_UUID}),
        json!({"proxyHostIds":[]}),
        json!({"proxyHostIds":[FIRST_UUID, FIRST_UUID]}),
        json!({"proxyHostIds":[FIRST_UUID, FIRST_UUID.to_uppercase()]}),
        json!({"proxyHostIds":[FIRST_UUID, FIRST]}),
        json!({"proxyHostIds":[FIRST_UUID, 12]}),
        json!({"proxyHostIds":ids}),
    ] {
        assert_eq!(
            owner.authorize(&access, &malformed, None, true),
            Err(AuthorizationError::Invalid)
        );
    }
    let maximum = json!({"proxyHostIds":&ids[..MAX_HOST_TABLE_IDS]});
    assert_eq!(owner.authorize(&access, &maximum, None, true), Ok(None));
}
