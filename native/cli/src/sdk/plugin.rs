use crate::error::Result;
use regpick_core::plugin_fixtures;
use serde::Deserialize;
use serde_json::{Value, json};
use std::process::ExitCode;

pub const CHANNEL: &str = "--regpick-plugin-v1";

#[derive(Deserialize)]
#[serde(tag = "method", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Prepare {
        kind: String,
        plugin: Value,
        input: Value,
    },
    Source {
        name: String,
        locator: String,
        text: String,
    },
    Resource {
        component: String,
        claims: Value,
    },
    Resources {
        cases: Vec<(String, Value)>,
    },
}

fn execute(request: Request) -> Result<Value> {
    match request {
        Request::Prepare {
            kind,
            plugin,
            input,
        } => {
            plugin_fixtures::prepare(&kind, plugin, &input)?;
            Ok(Value::Null)
        }
        Request::Source {
            name,
            locator,
            text,
        } => plugin_fixtures::source(&name, &locator, &text),
        Request::Resource { component, claims } => plugin_fixtures::resource(&component, claims),
        Request::Resources { cases } => {
            plugin_fixtures::resources(cases).map(|errors| json!(errors))
        }
    }
}

pub fn run() -> ExitCode {
    super::pure(execute)
}
