use super::*;
use models::{Error, Fact, Scan, Status, Watch};

fn project(value: Value) -> (models::Candidate, Fact) {
    labels::project(serde_json::from_value(value).unwrap()).unwrap()
}

fn scan(value: Value) -> Scan {
    let (candidate, fact) = project(value);
    Scan {
        candidates: vec![candidate],
        facts: Ok(vec![fact]),
    }
}

#[test]
fn facts_expose_only_selected_valid_values_and_classify_rejected_inputs() {
    let mut valid = container('a');
    let labels = valid["Config"]["Labels"].as_object_mut().unwrap();
    labels.insert("com.docker.compose.project".into(), json!("stack"));
    labels.insert("com.docker.compose.service".into(), json!("web"));
    labels.insert(
        "rentnerproxy.domains".into(),
        json!(" B.example.com, a.example.com "),
    );
    labels.insert("rentnerproxy.protocol".into(), json!("https"));
    labels.insert("rentnerproxy.certificate".into(), json!(ACTOR));
    labels.insert(
        "rentnerproxy.upstream-tls-server-name".into(),
        json!("private-tls.example.net"),
    );
    let (_, fact) = project(valid.clone());
    assert_eq!(
        serde_json::to_value(fact).unwrap(),
        json!({
            "containerId": "a".repeat(64),
            "source": {"kind":"compose", "project":"stack", "service":"web"},
            "domains":["a.example.com","b.example.com"],
            "scheme":"https",
            "port":"valid",
            "network":"valid",
            "target":{"scheme":"https","address":"172.22.0.5","port":8080,"network":"proxy"},
            "running":true,
            "paused":false,
            "restarting":false,
            "unsupportedLabel":false,
            "unsupportedOrchestrator":false,
            "certificate":"valid",
            "accessPolicy":"absent",
            "tlsServerName":"valid"
        })
    );

    let labels = valid["Config"]["Labels"].as_object_mut().unwrap();
    labels.insert("rentnerproxy.id".into(), json!("rejected source"));
    labels.insert(
        "rentnerproxy.domains".into(),
        json!("visible.example.com,rejected domain"),
    );
    labels.insert("rentnerproxy.protocol".into(), json!("rejected protocol"));
    labels.insert(
        "rentnerproxy.access-policy".into(),
        json!("rejected reference"),
    );
    labels.insert("rentnerproxy.unknown".into(), json!("rejected label"));
    labels.insert("io.kubernetes.synthetic".into(), json!("opaque metadata"));
    let (_, fact) = project(valid);
    assert_eq!(
        serde_json::to_value(fact).unwrap(),
        json!({
            "containerId": "a".repeat(64),
            "source":null,
            "domains":null,
            "scheme":null,
            "port":"valid",
            "network":"valid",
            "target":null,
            "running":true,
            "paused":false,
            "restarting":false,
            "unsupportedLabel":true,
            "unsupportedOrchestrator":true,
            "certificate":"valid",
            "accessPolicy":"invalid",
            "tlsServerName":"valid"
        })
    );
}

#[test]
fn serialized_fact_budget_rejects_the_whole_export() {
    let (_, mut fact) = project(container('a'));
    let domains = (0..100)
        .map(|index| format!("{}.{index}.example.com", "a".repeat(60)))
        .collect();
    fact.domains = Some(domains);
    assert!(client::bounded_facts(vec![fact.clone(); 16]).is_ok());
    assert_eq!(
        client::bounded_facts(vec![fact; 256]).unwrap_err(),
        Error::InventoryTooLarge
    );
}

#[tokio::test]
async fn facts_and_watch_share_the_cursor_without_changing_the_v1_snapshot() {
    let path = directory();
    let discovery = Discovery::new(path.clone());
    assert_eq!(
        discovery.observations().await.err(),
        Some(Error::EndpointUnavailable)
    );
    let document = discovery
        .save(save(Some("http://docker:2375".into()), true, 0))
        .await
        .unwrap()
        .configuration;
    assert_eq!(
        discovery.observations().await.err(),
        Some(Error::EndpointUnavailable)
    );
    let mut input = container('a');
    input["State"]["Paused"] = json!(true);
    discovery
        .publish(&document, Some(scan(input.clone())), None)
        .await;
    let first = discovery.observations().await.unwrap();
    let old_snapshot = serde_json::to_value(discovery.status().await.unwrap()).unwrap();
    assert!(old_snapshot.get("facts").is_none());
    assert_eq!(
        first.cursor,
        discovery.watch(Watch::default()).await.unwrap().cursor
    );

    discovery
        .publish(&document, Some(scan(input.clone())), None)
        .await;
    assert_eq!(first.cursor, discovery.observations().await.unwrap().cursor);
    input["State"]["Restarting"] = json!(true);
    discovery
        .publish(&document, Some(scan(input.clone())), None)
        .await;
    let second = discovery.observations().await.unwrap();
    assert_ne!(first.cursor, second.cursor);
    assert_eq!(
        second.cursor,
        discovery.watch(Watch::default()).await.unwrap().cursor
    );
    assert_eq!(
        old_snapshot,
        serde_json::to_value(discovery.status().await.unwrap()).unwrap()
    );

    let mut overflow = scan(input.clone());
    overflow.facts = Err(Error::InventoryTooLarge);
    discovery.publish(&document, Some(overflow), None).await;
    assert_eq!(
        discovery.observations().await.err(),
        Some(Error::InventoryTooLarge)
    );
    assert_eq!(discovery.status().await.unwrap().status, Status::Ready);
    discovery
        .publish(&document, None, Some(Error::EndpointUnavailable))
        .await;
    assert_eq!(
        discovery.observations().await.err(),
        Some(Error::EndpointUnavailable)
    );
    assert!(discovery.status().await.unwrap().stale);

    discovery
        .publish(&document, Some(scan(input.clone())), None)
        .await;
    std::fs::write(path.join("docker-discovery-restore-paused"), b"1").unwrap();
    assert_eq!(
        discovery.observations().await.err(),
        Some(Error::EndpointUnavailable)
    );
    assert_eq!(discovery.status().await.unwrap().status, Status::Paused);
    let mut request = save(
        Some("http://replacement:2375".into()),
        true,
        document.revision,
    );
    request.acknowledge_restore = true;
    let replacement = discovery.save(request).await.unwrap().configuration;
    discovery
        .publish(&document, Some(scan(input.clone())), None)
        .await;
    assert_eq!(
        discovery.observations().await.err(),
        Some(Error::EndpointUnavailable)
    );
    discovery
        .publish(&replacement, Some(scan(input)), None)
        .await;
    let current = discovery.observations().await.unwrap();
    assert_ne!(current.cursor, second.cursor);
    assert!(current.configuration == replacement);
    std::fs::remove_dir_all(path).unwrap();
}
