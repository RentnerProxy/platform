use super::{dns::DnsError, resolver::Resolver, upstream};
use crate::{models::ValidatedProxyConfig, runtime::renderer::upstream_dial};
use std::{collections::BTreeMap, net::IpAddr, time::Duration};
use tokio::time::Instant;

pub(super) fn allowed(host: &str, addresses: &[IpAddr]) -> bool {
    !addresses.is_empty()
        && host != "localhost"
        && !host.ends_with(".localhost")
        && addresses
            .iter()
            .map(IpAddr::to_canonical)
            .all(|ip| upstream::allowed(ip) && !ip.is_loopback())
        && all_nonlocal(addresses)
}

#[cfg(unix)]
fn all_nonlocal(addresses: &[IpAddr]) -> bool {
    let mut list = std::ptr::null_mut();
    // getifaddrs returns a single owned list. Each sockaddr has the layout
    // selected by sa_family and lives until the matching freeifaddrs below.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return false;
        }
        let mut current = list;
        let mut nonlocal = true;
        while let Some(interface) = current.as_ref() {
            current = interface.ifa_next;
            let Some(address) = interface.ifa_addr.as_ref() else {
                continue;
            };
            let ip = match i32::from(address.sa_family) {
                libc::AF_INET => {
                    let v4 = &*interface.ifa_addr.cast::<libc::sockaddr_in>();
                    IpAddr::from(v4.sin_addr.s_addr.to_ne_bytes())
                }
                libc::AF_INET6 => {
                    let v6 = &*interface.ifa_addr.cast::<libc::sockaddr_in6>();
                    IpAddr::from(v6.sin6_addr.s6_addr).to_canonical()
                }
                _ => continue,
            };
            if addresses.iter().any(|address| address.to_canonical() == ip) {
                nonlocal = false;
                break;
            }
        }
        libc::freeifaddrs(list);
        nonlocal
    }
}

#[cfg(not(unix))]
fn all_nonlocal(addresses: &[IpAddr]) -> bool {
    use std::{
        io::ErrorKind,
        net::{SocketAddr, UdpSocket},
    };
    addresses.iter().all(|address| {
        UdpSocket::bind(SocketAddr::new(address.to_canonical(), 0))
            .is_err_and(|error| error.kind() == ErrorKind::AddrNotAvailable)
    })
}

async fn resolve(
    host: &str,
    resolver: &mut Option<Resolver>,
    deadline: Instant,
) -> Result<Vec<IpAddr>, DnsError> {
    if !crate::proxy::is_valid_forward_host(host)
        || host == "localhost"
        || host.ends_with(".localhost")
    {
        return Err(DnsError::Invalid);
    }
    let addresses = if let Ok(ip) = host.parse() {
        vec![ip]
    } else {
        if resolver.is_none() {
            *resolver = Some(Resolver::system()?);
        }
        resolver
            .as_ref()
            .ok_or(DnsError::Failed)?
            .upstream_addresses(host, deadline)
            .await?
    };
    if allowed(host, &addresses) {
        Ok(addresses)
    } else {
        Err(DnsError::Invalid)
    }
}

pub(crate) async fn validate_app_upstream(host: &str) -> Option<bool> {
    match resolve(host, &mut None, Instant::now() + Duration::from_secs(1)).await {
        Ok(_) => Some(true),
        Err(DnsError::Missing | DnsError::Invalid) => Some(false),
        Err(DnsError::Failed | DnsError::Timeout) => None,
    }
}

/// Pins each distinct hostname once per configuration, including ordered pool members.
/// The desired snapshot retains its DNS names and TLS identities across restarts.
pub(crate) async fn pin_app_upstreams(
    config: &mut ValidatedProxyConfig,
) -> Result<(), crate::runtime::RuntimeError> {
    let mut resolved = BTreeMap::new();
    let mut resolver = None;
    let deadline = Instant::now() + Duration::from_secs(5);
    for host in config.proxy_hosts.iter_mut().filter(|host| host.app_owned) {
        let members: Vec<_> = match &host.upstream_pool {
            Some(pool) => pool
                .members
                .iter()
                .map(|member| (&member.host, member.port))
                .collect(),
            None => vec![(&host.forward_host, host.forward_port)],
        };
        for (name, port) in members {
            let addresses = match resolved.entry(name.clone()) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => entry.insert(
                    resolve(name, &mut resolver, deadline)
                        .await
                        .map_err(|_| crate::runtime::RuntimeError::ApplyFailed)?,
                ),
            };
            host.app_upstream_pins
                .insert(upstream_dial(name, port), addresses.clone());
        }
    }
    Ok(())
}
