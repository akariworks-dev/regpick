//! Exercise actual tracking, reviewed application, conflict detection and
//! removal in one temporary project. Nothing is read from the user's app.
use crate::cli;
use crate::error::{Error, Result};
use crate::output;
use regpick_core::LOCKFILE;
use regpick_core::commands;
use regpick_core::invocation::Command;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

const FILE: &str = "src/components/ui/button.tsx";

fn button(padding: u8, height: u8) -> String {
    format!(
        r#"export function Button() {{
  return (
    <button
      className="px-{padding} py-2"
      type="button"
      style={{{{ minHeight: {height} }}}}
    >
      Save
    </button>
  );
}}
"#
    )
}

fn publish(root: &Path, padding: u8, height: u8) -> Result<()> {
    let item = json!({"name":"button","type":"registry:ui","files":[
        {"path":"ui/button.tsx","type":"registry:ui","content":button(padding,height)}
    ]});
    fs::write(root.join("r/button.json"), item.to_string())?;
    Ok(())
}

fn step(root: &Path, words: &[&str]) -> Result<Value> {
    let label = words.join(" ");
    output::line!("\nregpick {label}");
    let raw: Vec<_> = words.iter().map(|s| (*s).to_owned()).collect();
    let mut args = crate::cli::parse(&raw)?;
    args.root = root.to_owned();
    args.isolated = true;
    let report = match args.command {
        Command::Track => commands::track(&args)?,
        Command::Update => commands::install(&args)?,
        Command::Status => commands::inspect(&args)?,
        Command::Remove => commands::remove(&args)?,
        _ => return Err(Error::validation("Invalid demo step.")),
    };
    crate::render(&report);
    if !matches!(
        cli::verdict::Verdict::command(&args, &report),
        cli::verdict::Verdict::Success
    ) {
        return Err(Error::validation(format!("Demo command failed: {label}")));
    }
    Ok(report)
}

fn walkthrough(root: &Path) -> Result<()> {
    let file = root.join(FILE);
    let lock = root.join(LOCKFILE);
    let read = || fs::read_to_string(&file);
    fs::create_dir_all(root.join("src/components/ui"))?;
    fs::create_dir(root.join("r"))?;
    fs::write(root.join("package.json"), r#"{"private":true}"#)?;
    fs::write(
        root.join("components.json"),
        json!({
            "aliases":{"components":"@/components","utils":"@/lib/utils"},
            "registries":{"@demo":"r/{name}.json"}
        })
        .to_string(),
    )?;
    fs::write(
        root.join("tsconfig.json"),
        r#"{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}"#,
    )?;
    publish(root, 3, 40)?;
    fs::write(&file, button(3, 40))?;
    output::line!("Verify the existing button and save its original before editing.");
    step(
        root,
        &["track", "@demo/button", "--portable", "--offline", "--yes"],
    )?;

    output::line!(
        "\nYou changed the padding from px-3 to px-5. The registry raised minHeight from 40 to 44."
    );
    fs::write(&file, button(5, 40))?;
    publish(root, 3, 44)?;
    let tracked = fs::read(&lock)?;
    let preview = step(
        root,
        &["update", "button", "--merge", "--offline", "--diff"],
    )?;
    let id = preview["planId"]
        .as_str()
        .ok_or_else(|| Error::validation("Expected a reviewed update plan."))?;
    if preview["components"][0]["files"]["details"][0]["action"] != "merge"
        || fs::read(&lock)? != tracked
        || read()? != button(5, 40)
    {
        return Err(Error::validation("Expected a read-only merge preview."));
    }
    step(
        root,
        &[
            "update",
            "button",
            "--merge",
            "--offline",
            "--expect-plan",
            id,
            "--yes",
        ],
    )?;
    if read()? != button(5, 44) {
        return Err(Error::validation("Demo merge failed."));
    }

    output::line!(
        "\nThe button keeps px-5 and now has minHeight 44. Check local edits and registry updates separately."
    );
    let applied = fs::read(&lock)?;
    let local = step(root, &["status"])?;
    let registry = step(
        root,
        &["update", "button", "--merge", "--offline", "--check"],
    )?;
    if local["components"][0]["files"][0]["status"] != "modified"
        || registry["status"] != "up_to_date"
    {
        return Err(Error::validation(
            "Expected a customized button at the current registry revision.",
        ));
    }
    output::line!("The file is modified locally. The registry check reports up_to_date in JSON.");

    output::line!(
        "\nThe registry now changes px-3 to px-4 on the same line you edited. It also raises minHeight to 48."
    );
    publish(root, 4, 48)?;
    let conflict = step(
        root,
        &["update", "button", "--merge", "--offline", "--diff"],
    )?;
    if conflict["components"][0]["files"]["details"][0]["mergeIssue"] != "overlap"
        || fs::read(&lock)? != applied
        || read()? != button(5, 44)
    {
        return Err(Error::validation(
            "Expected a conflict with the local button unchanged.",
        ));
    }
    output::line!(
        "\nBoth choices cover the whole file. Keeping your file now would skip the height change on line 6.\nTo take just the height, edit it to 48, preview again and keep the reviewed local file."
    );
    output::line!(
        "\nLeave this update pending. In a separate removal, check that your edited file survives."
    );
    step(root, &["remove", "button", "--yes"])?;
    if read()? != button(5, 44) {
        return Err(Error::validation("Demo lost local edits."));
    }
    output::line!("Removal stopped tracking and kept your edited file.");
    Ok(())
}

pub fn run() -> Result<String> {
    let demo = tempfile::Builder::new().prefix("regpick-demo-").tempdir()?;
    output::line!("Offline demo in a temporary project. Only the demo approves its own writes.");
    let result = walkthrough(&regpick_core::canonical(demo.path())?.join("app"));
    demo.close()?;
    result?;
    Ok("Demo cleaned up. Try regpick track in an interactive terminal.\n".into())
}
