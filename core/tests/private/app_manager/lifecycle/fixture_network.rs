use std::{
    fs, io,
    net::{Ipv4Addr, TcpListener, UdpSocket},
    os::fd::AsRawFd,
};

pub(super) const METADATA_ADDRESS: Ipv4Addr = Ipv4Addr::new(93, 184, 216, 34);
pub(super) const RELEASE_ADDRESS: Ipv4Addr = Ipv4Addr::new(93, 184, 216, 35);

pub(super) fn require_isolated() {
    let interfaces = fs::read_dir("/sys/class/net")
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    assert_eq!(
        interfaces,
        ["lo"],
        "expected a loopback-only fixture namespace"
    );
    let ipv4 = fs::read_to_string("/proc/net/route").unwrap();
    assert!(
        ipv4.lines().skip(1).all(|line| {
            let mut fields = line.split_whitespace();
            fields.next() == Some("lo") && fields.next().is_some_and(|route| route != "00000000")
        }),
        "unexpected IPv4 fixture route"
    );
    match fs::read_to_string("/proc/net/ipv6_route") {
        Ok(ipv6) => assert!(
            ipv6.lines()
                .all(|line| line.split_whitespace().last() == Some("lo")),
            "unexpected IPv6 fixture route"
        ),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => panic!("Could not check IPv6 fixture routes: {error}"),
    }
}

fn configure_address(
    socket: &UdpSocket,
    interface: &[u8],
    address: Ipv4Addr,
    request: libc::c_ulong,
) {
    // Both Linux socket address forms are 16-byte C structs. The ioctl interprets
    // ifru_addr as sockaddr_in because its address family is AF_INET.
    let address = libc::sockaddr_in {
        sin_family: libc::AF_INET as libc::sa_family_t,
        sin_port: 0,
        sin_addr: libc::in_addr {
            s_addr: u32::from_ne_bytes(address.octets()),
        },
        sin_zero: [0; 8],
    };
    // An ifreq starts with a NUL-terminated device name and a zeroed request union.
    let mut device: libc::ifreq = unsafe { std::mem::zeroed() };
    for (out, byte) in device.ifr_name.iter_mut().zip(interface) {
        *out = *byte as libc::c_char;
    }
    device.ifr_ifru.ifru_addr =
        unsafe { std::mem::transmute::<libc::sockaddr_in, libc::sockaddr>(address) };
    // The ioctl request type differs between glibc and musl.
    #[allow(clippy::unnecessary_cast)]
    let code = unsafe { libc::ioctl(socket.as_raw_fd(), request as _, &raw const device) };
    assert_eq!(
        code,
        0,
        "could not configure fixture alias: {}",
        io::Error::last_os_error()
    );
}

#[test]
#[ignore = "requires a disposable loopback-only namespace and CAP_NET_ADMIN"]
fn privileged_prepare_distribution_network() {
    require_isolated();
    let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    for (interface, address) in [(b"lo:rp0", METADATA_ADDRESS), (b"lo:rp1", RELEASE_ADDRESS)] {
        configure_address(&socket, interface, address, libc::SIOCSIFADDR);
        configure_address(
            &socket,
            interface,
            Ipv4Addr::BROADCAST,
            libc::SIOCSIFNETMASK,
        );
        TcpListener::bind((address, 0)).expect("fixture alias must be local");
    }
    require_isolated();
}
