use super::{dns::DnsError, resolver::Resolver};
use crate::proxy::{app_upstream_address_allowed, app_upstream_host_allowed};
use std::{net::IpAddr, time::Duration};
use tokio::time::Instant;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Access {
    Allowed,
    Restricted,
    Indeterminate,
}

pub(super) fn access(host: &str, addresses: &[IpAddr]) -> Access {
    if addresses.is_empty() {
        return Access::Indeterminate;
    }
    if !app_upstream_host_allowed(host)
        || !addresses.iter().copied().all(app_upstream_address_allowed)
    {
        return Access::Restricted;
    }
    interface_access(addresses)
}

pub(super) fn allowed(host: &str, addresses: &[IpAddr]) -> bool {
    access(host, addresses) == Access::Allowed
}

#[cfg(unix)]
fn interface_access(addresses: &[IpAddr]) -> Access {
    let mut list = std::ptr::null_mut();
    // getifaddrs returns a single owned list. Each sockaddr has the layout
    // selected by sa_family and lives until the matching freeifaddrs below.
    unsafe {
        if libc::getifaddrs(&mut list) != 0 {
            return Access::Indeterminate;
        }
        let mut current = list;
        let mut access = Access::Allowed;
        while let Some(interface) = current.as_ref() {
            current = interface.ifa_next;
            let Some(address) = std::ptr::NonNull::new(interface.ifa_addr) else {
                continue;
            };
            let ip = match i32::from(address.as_ref().sa_family) {
                libc::AF_INET => {
                    let v4 = address.cast::<libc::sockaddr_in>().as_ref();
                    IpAddr::from(v4.sin_addr.s_addr.to_ne_bytes())
                }
                libc::AF_INET6 => {
                    let v6 = address.cast::<libc::sockaddr_in6>().as_ref();
                    IpAddr::from(v6.sin6_addr.s6_addr).to_canonical()
                }
                _ => continue,
            };
            if addresses.iter().any(|address| address.to_canonical() == ip) {
                access = Access::Restricted;
                break;
            }
        }
        libc::freeifaddrs(list);
        access
    }
}

#[cfg(not(unix))]
fn interface_access(addresses: &[IpAddr]) -> Access {
    use std::{
        io::ErrorKind,
        net::{SocketAddr, UdpSocket},
    };
    for address in addresses {
        match UdpSocket::bind(SocketAddr::new(address.to_canonical(), 0)) {
            Ok(_) => return Access::Restricted,
            Err(error) if error.kind() == ErrorKind::AddrNotAvailable => {}
            Err(_) => return Access::Indeterminate,
        }
    }
    Access::Allowed
}

async fn resolve(host: &str, deadline: Instant) -> Result<Vec<IpAddr>, DnsError> {
    if !app_upstream_host_allowed(host) {
        return Err(DnsError::Invalid);
    }
    let addresses = if let Ok(ip) = host.parse() {
        vec![ip]
    } else {
        Resolver::system()?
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
    match resolve(host, Instant::now() + Duration::from_secs(1)).await {
        Ok(_) => Some(true),
        Err(DnsError::Missing | DnsError::Invalid) => Some(false),
        Err(DnsError::Failed | DnsError::Timeout) => None,
    }
}
