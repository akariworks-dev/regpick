//! Treat plugin replies as data. A source may supply inline files only,
//! and a resource may claim individual values on allowed document paths.
use super::Plugins;
use crate::documents::model::{Property, Variable, document_path};
use crate::error::{Error, Result};
use crate::http::Http;
use crate::registry::{Manifest, Origin, entries};
use serde::Deserialize;
use serde_json::{Value, json};

fn invalid(message: impl Into<String>) -> Error {
    Error::new("RegistryError", message)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Claim {
    JsonProperty(Property),
    CssVariable(Variable),
}

impl Plugins {
    pub fn source(&mut self, source: &str, http: &Http) -> Result<Option<(Vec<Value>, Origin)>> {
        let Some(&index) = source
            .split_once("://")
            .and_then(|(scheme, _)| self.sources.get(scheme))
        else {
            return Ok(None);
        };
        let plugin = &self.definitions[index];
        let name = &plugin.name;
        let request =
            json!({"method":"source","slot":plugin.slot,"locator":source,"offline":http.offline()});
        let text: String = self
            .host
            .as_mut()
            .expect("registered source")
            .call_with_http(&request, Some(http))?;
        let items = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text))
            .ok()
            .and_then(|raw| entries(raw).ok())
            .ok_or_else(|| {
                invalid(format!(
                    "Source plugin {name} must return a valid UTF-8 JSON manifest."
                ))
            })?;
        for item in &items {
            if !item["files"].as_array().is_some_and(|files| {
                files
                    .iter()
                    .all(|f| f["content"].is_string() && f.get("url").is_none())
            }) {
                return Err(invalid(format!(
                    "Source plugin {name} requires inline items and file content."
                )));
            }
        }
        Ok(Some((
            items,
            Origin {
                source: source.into(),
                provider: Some(index),
                adapter: format!("source:{name}").into(),
            },
        )))
    }

    pub fn resolve(&mut self, manifest: &mut Manifest) -> Result<()> {
        for item in manifest.items.values_mut() {
            for (index, resource) in std::mem::take(&mut item.resources).into_iter().enumerate() {
                let name = resource.kind;
                let location = format!("{} resources[{index}]", item.name);
                let Some(&provider) = self.resources.get(&name) else {
                    return Err(invalid(format!(
                        "Missing resource definition for {name} in {location}."
                    )));
                };
                let plugin = &self.definitions[provider];
                let request = json!({"method":"resources","slot":plugin.slot,"index":index,"input":{"component":item.name,"value":resource.value}});
                let claims: Vec<Claim> = self
                    .host
                    .as_mut()
                    .expect("registered resource")
                    .call(&request)?;
                let invalid_claim = || {
                    invalid(format!(
                        "Resource {name} in {location} must resolve to valid JSON properties or CSS variables."
                    ))
                };
                if claims.is_empty() {
                    return Err(invalid_claim());
                }
                for claim in claims {
                    let target = match claim {
                        Claim::JsonProperty(p) if p.valid() => {
                            let target =
                                json!({"kind":"json-property","path":p.path,"pointer":p.pointer});
                            item.json_properties.push(p);
                            target
                        }
                        Claim::CssVariable(v) if v.valid() && document_path(&v.path, ".css") => {
                            let target = json!({"kind":"css-variable","path":v.path,"selector":v.selector,"name":v.name});
                            item.css_variables.push(v);
                            target
                        }
                        _ => return Err(invalid_claim()),
                    };
                    item.resource_origins.push((provider, target));
                }
            }
        }
        Ok(())
    }
}
