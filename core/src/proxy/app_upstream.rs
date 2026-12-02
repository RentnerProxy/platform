use ipnet::IpNet;
use std::{net::IpAddr, sync::LazyLock};

const RESTRICTED_NETWORKS: &[&str] = &[
    "0.0.0.0/8",
    "169.254.0.0/16",
    "224.0.0.0/3",
    "100.100.100.200/32",
    "168.63.129.16/32",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "::/128",
    "ff00::/8",
    "fe80::/10",
    "fd00:ec2::254/128",
    "2002::/16",
    "2001::/32",
    "64:ff9b::/32",
];
const LOOPBACK_NETWORKS: &[&str] = &["127.0.0.0/8", "::1/128"];

static RESTRICTED: LazyLock<Vec<IpNet>> = LazyLock::new(|| parse(RESTRICTED_NETWORKS));
static LOOPBACK: LazyLock<Vec<IpNet>> = LazyLock::new(|| parse(LOOPBACK_NETWORKS));

fn parse(networks: &[&str]) -> Vec<IpNet> {
    networks
        .iter()
        .map(|network| network.parse().expect("static upstream network"))
        .collect()
}

/// Supply the same address rules to the data plane and trusted app diagnostics.
pub(crate) fn app_upstream_denied_networks() -> Vec<&'static str> {
    RESTRICTED_NETWORKS
        .iter()
        .chain(LOOPBACK_NETWORKS)
        .copied()
        .collect()
}

pub(crate) fn diagnostic_upstream_address_allowed(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    !RESTRICTED.iter().any(|network| network.contains(&ip))
}

pub(crate) fn app_upstream_address_allowed(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    diagnostic_upstream_address_allowed(ip) && !LOOPBACK.iter().any(|network| network.contains(&ip))
}

pub(crate) fn app_upstream_host_allowed(host: &str) -> bool {
    super::is_valid_forward_host(host)
        && host != "localhost"
        && !host.ends_with(".localhost")
        && host
            .parse::<IpAddr>()
            .map_or(true, app_upstream_address_allowed)
}
