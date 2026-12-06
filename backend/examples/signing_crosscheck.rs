use std::env;
use std::process;

use hookrelay::services::signing::{
    DEFAULT_SIGNATURE_TOLERANCE_SECS, sign_webhook_header, verify_webhook_signature,
};

fn usage() -> ! {
    eprintln!(
        "Usage:\n  \
         signing_crosscheck sign <webhook_id> <timestamp_unix> <raw_body> <secret1> [secret2 ...]\n  \
         signing_crosscheck verify <secret> <webhook_id> <timestamp_unix> <raw_body> <signature_header> <now_unix>"
    );
    process::exit(2);
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let Some(cmd) = args.first().map(String::as_str) else {
        usage();
    };

    match cmd {
        "sign" => {
            if args.len() < 5 {
                usage();
            }
            let webhook_id = &args[1];
            let timestamp: i64 = args[2].parse().unwrap_or_else(|err| {
                eprintln!("invalid timestamp: {err}");
                process::exit(2);
            });
            let raw_body = args[3].as_bytes();
            let secrets: Vec<String> = args[4..].to_vec();
            match sign_webhook_header(&secrets, webhook_id, timestamp, raw_body) {
                Ok(header) => println!("{header}"),
                Err(err) => {
                    eprintln!("sign error: {err}");
                    process::exit(1);
                }
            }
        }
        "verify" => {
            if args.len() != 7 {
                usage();
            }
            let secret = &args[1];
            let webhook_id = &args[2];
            let webhook_timestamp = &args[3];
            let raw_body = args[4].as_bytes();
            let signature_header = &args[5];
            let now_unix: i64 = args[6].parse().unwrap_or_else(|err| {
                eprintln!("invalid now_unix: {err}");
                process::exit(2);
            });
            match verify_webhook_signature(
                secret,
                webhook_id,
                webhook_timestamp,
                raw_body,
                signature_header,
                now_unix,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ) {
                Ok(()) => println!("ok"),
                Err(err) => {
                    eprintln!("verify error: {err}");
                    process::exit(1);
                }
            }
        }
        _ => usage(),
    }
}
