use std::{
    fs,
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    os::unix::net::UnixListener,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

static TERMINATED: AtomicBool = AtomicBool::new(false);
const SIGTERM: i32 = 15;
const RLIMIT_FSIZE: u32 = 1;
const RLIMIT_CORE: u32 = 4;
const RLIMIT_NOFILE: u32 = 7;
const PR_GET_DUMPABLE: i32 = 3;
const PR_SET_DUMPABLE: i32 = 4;

#[repr(C)]
struct Limit {
    current: u64,
    maximum: u64,
}

unsafe extern "C" {
    fn signal(number: i32, handler: extern "C" fn(i32)) -> usize;
    fn getrlimit(resource: u32, limit: *mut Limit) -> i32;
    fn prctl(operation: i32, ...) -> i32;
}

extern "C" fn terminate(_: i32) {
    TERMINATED.store(true, Ordering::Relaxed);
}

fn main() {
    // The test executable runs after exec as the managed app user.
    for (resource, maximum) in [
        (RLIMIT_NOFILE, 128),
        (RLIMIT_FSIZE, 128 * 1024 * 1024),
        (RLIMIT_CORE, 0),
    ] {
        let mut limit = Limit {
            current: 0,
            maximum: 0,
        };
        assert_eq!(unsafe { getrlimit(resource, &mut limit) }, 0);
        assert!(limit.maximum <= maximum);
        assert!(limit.current <= limit.maximum);
    }
    // Linux permits a host policy to retain root-only dumpability for restricted executables.
    assert!(matches!(
        unsafe { prctl(PR_GET_DUMPABLE, 0usize, 0usize, 0usize, 0usize) },
        0 | 2
    ));
    match std::fs::read_to_string("/proc/self/coredump_filter") {
        Ok(filter) => assert_eq!(u32::from_str_radix(filter.trim(), 16).unwrap(), 0),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => panic!("Could not inspect the app's core dump filter: {error}"),
    }
    assert_eq!(
        unsafe { prctl(PR_SET_DUMPABLE, 1usize, 0usize, 0usize, 0usize) },
        -1
    );
    // The test fixture is single-threaded and the handler only stores a flag.
    unsafe { signal(SIGTERM, terminate) };
    let mut bootstrap = String::new();
    std::io::stdin().read_to_string(&mut bootstrap).unwrap();
    let (_, suffix) = bootstrap.split_once("\"appSocket\":\"").unwrap();
    let (socket, _) = suffix.split_once('"').unwrap();
    let listener = UnixListener::bind(socket).unwrap();
    listener.set_nonblocking(true).unwrap();
    // A marker in the data directory makes only the next start stay alive with an unsupported
    // protocol, so the platform never sees it ready.
    let protocol = if fs::remove_file("fixture-never-ready").is_ok() {
        "9.9.9"
    } else {
        "1.0.0"
    };
    fs::write("app-pid", std::process::id().to_string()).unwrap();
    loop {
        if TERMINATED.swap(false, Ordering::Relaxed) {
            if Path::new("fixture-ignore-term").exists() {
                fs::write("fixture-term-seen", []).unwrap();
            } else {
                fs::write("fixture-term-completed", []).unwrap();
                return;
            }
        }
        if fs::remove_file("fixture-exit").is_ok() {
            let mut stderr = std::io::stderr().lock();
            writeln!(stderr, "discarded prefix").unwrap();
            stderr.write_all(&[b'z'; 64 * 1024]).unwrap();
            println!("discarded stdout");
            writeln!(stderr, "final stderr").unwrap();
            std::process::exit(1);
        }
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            Err(error) => panic!("{error}"),
        };
        let mut input = BufReader::new(&stream);
        let mut line = String::new();
        input.read_line(&mut line).unwrap();
        let health = line.starts_with("GET /app/v1/health ");
        let provider = line.starts_with("POST /app/v1/providers/fixture-monitor ");
        let mut length = 0;
        loop {
            line.clear();
            if input.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse().unwrap();
            }
        }
        // Read a provider invocation completely before answering it.
        let mut request = vec![0; length];
        input.read_exact(&mut request).unwrap();
        let body = if health {
            r#"{"healthy":true}"#.to_owned()
        } else if provider {
            r#"{"profile":"monitoring","payload":{"samples":[]}}"#.to_owned()
        } else {
            format!(
                r#"{{"ready":true,"protocolVersion":"{protocol}","providers":[{{"id":"fixture-monitor","profile":"monitoring","version":"1.0.0"}}]}}"#
            )
        };
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
    }
}
