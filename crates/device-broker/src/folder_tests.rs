//! Tests of folder grants in the store: the registry, what a folder grant may list, and
//! the check at the effect.

use crate::fixtures::{command, context, grant, NOW};
use crate::folders::{FolderId, FolderIdentity, FolderOwner, PickedFolder, MAX_FOLDERS};
use crate::grants::{ConsentError, GrantError, GrantStore, Resolved, TargetState};
use crate::journal::{JournalRecord, LoadOutcome, MemoryJournal, StoreJournal};
use dewee_device_protocol::{
    ActionName, CommandEnvelope, FailureCode, ResourceRef, TargetId, FOLDER_PICK,
};
use std::collections::BTreeSet;
use std::sync::Arc;

fn picked(n: u64) -> PickedFolder {
    PickedFolder {
        path: format!("/home/someone/Folder {n}"),
        label: format!("Folder {n}"),
        identity: FolderIdentity {
            dev: 1,
            ino: n,
            created_ns: 0,
        },
    }
}

/// The person the fixture grant is for.
fn owner() -> FolderOwner {
    FolderOwner {
        tenant_id: grant().tenant_id,
        principal_id: grant().principal_id,
    }
}

fn actions(names: &[&str]) -> BTreeSet<ActionName> {
    names.iter().map(|n| ActionName::new(*n).unwrap()).collect()
}

/// A store with folder 1 registered, and its id.
fn store_with_folder() -> (GrantStore, FolderId) {
    let mut s = GrantStore::new();
    let window = s.consent_window().unwrap();
    let id = s
        .register_folder(&window, &owner(), picked(1), NOW)
        .unwrap();
    (s, id)
}

fn folder_grant(id: &FolderId) -> crate::grants::Grant {
    let mut g = grant();
    g.resource = id.resource();
    g.actions = actions(&["files.list", "files.read", "files.write"]);
    g
}

fn folder_command(id: &FolderId, action: &str) -> CommandEnvelope {
    let mut c = command();
    c.resource = id.resource();
    c.target_id = TargetId::new(id.resource().as_str()).unwrap();
    c.action = ActionName::new(action).unwrap();
    c
}

fn folder_context(id: &FolderId, resolved: Resolved) -> crate::grants::AuthorityContext {
    let mut ctx = context();
    ctx.target = TargetState {
        target_id: TargetId::new(id.resource().as_str()).unwrap(),
        resolved,
    };
    ctx
}

#[test]
fn a_new_folder_under_a_reused_inode_gets_a_new_id() {
    let mut s = GrantStore::new();
    let window = s.consent_window().unwrap();
    let mut first = picked(1);
    first.identity.created_ns = 1_000;
    let a = s
        .register_folder(&window, &owner(), first.clone(), NOW)
        .unwrap();
    // Folder 1 was deleted; another directory, made later, got its device and inode.
    let mut second = picked(1);
    second.path = "/home/someone/Other".into();
    second.identity.created_ns = 2_000;
    let b = s.register_folder(&window, &owner(), second, NOW).unwrap();
    assert_ne!(a, b);
    // The old id still names only the old folder, which its grants then fail to open.
    assert_eq!(s.folder(&a, &owner()), Some(&first));
}

#[test]
fn a_folder_picked_again_keeps_its_id() {
    let mut s = GrantStore::new();
    let window = s.consent_window().unwrap();
    let a = s
        .register_folder(&window, &owner(), picked(1), NOW)
        .unwrap();
    let b = s
        .register_folder(&window, &owner(), picked(2), NOW)
        .unwrap();
    assert_ne!(a, b);
    assert_eq!(
        s.register_folder(&window, &owner(), picked(1), NOW)
            .unwrap(),
        a
    );
    // The same path holding another directory is another folder.
    let mut replaced = picked(1);
    replaced.identity.ino = 99;
    assert_ne!(
        s.register_folder(&window, &owner(), replaced, NOW).unwrap(),
        a
    );
    assert_eq!(s.folder(&a, &owner()), Some(&picked(1)));
    // The same directory picked under another path (moved, or another spelling) keeps its
    // id, under the path picked last.
    let mut moved = picked(2);
    moved.path = "/home/someone/Renamed".into();
    assert_eq!(
        s.register_folder(&window, &owner(), moved.clone(), NOW)
            .unwrap(),
        b
    );
    assert_eq!(s.folder(&b, &owner()), Some(&moved));
    // The store's own debug output never prints a path.
    assert!(!format!("{s:?}").contains("/home/someone"));
}

#[test]
fn only_the_consent_window_registers_valid_folders() {
    let mut s = GrantStore::new();
    let window = s.consent_window().unwrap();
    let mut other = GrantStore::new();
    assert_eq!(
        other.register_folder(&window, &owner(), picked(1), NOW),
        Err(ConsentError::OtherStore)
    );
    let mut bad = picked(1);
    bad.label = "a\u{202E}b".into();
    assert_eq!(
        s.register_folder(&window, &owner(), bad, NOW),
        Err(ConsentError::InvalidFolder)
    );
}

#[test]
fn a_folder_grant_runs_only_on_a_known_folder_and_only_files_actions() {
    let (mut s, id) = store_with_folder();
    s.insert_fresh(folder_grant(&id), &context()).unwrap();
    let cmd = folder_command(&id, "files.read");
    let ctx = folder_context(&id, Resolved::Folder);
    assert!(s.check(&cmd, &ctx).is_ok());

    // Mixing files actions with desktop actions, either way, is refused.
    let mut mixed = folder_grant(&id);
    mixed.grant_id = dewee_device_protocol::GrantId::new("grant-2").unwrap();
    mixed.actions = actions(&["files.read", "screen.capture"]);
    assert_eq!(
        s.insert_fresh(mixed, &context()),
        Err(GrantError::Invalid(
            "folder grants list only files actions, and only they do"
        ))
    );
    let mut desktop = grant();
    desktop.grant_id = dewee_device_protocol::GrantId::new("grant-3").unwrap();
    desktop.actions = actions(&["files.read"]);
    assert!(matches!(
        s.insert_fresh(desktop, &context()),
        Err(GrantError::Invalid(_))
    ));
}

#[test]
fn no_consent_or_grant_names_an_unknown_folder_or_folder_pick() {
    let mut s = GrantStore::new();
    let window = s.consent_window().unwrap();
    let unknown = FolderId::new(format!("fld-{}", "a".repeat(26))).unwrap();
    let mut scope = crate::grants::ConsentScope {
        agent: grant().agent_id,
        session: grant().session_id,
        resource: unknown.resource(),
        mode: grant().mode,
        actions: actions(&["files.read"]),
        max_ttl_ms: 60_000,
    };
    assert_eq!(
        s.mint_consent(&window, scope.clone(), NOW),
        Err(ConsentError::UnknownFolder)
    );
    scope.resource = ResourceRef::new(FOLDER_PICK).unwrap();
    assert_eq!(
        s.mint_consent(&window, scope, NOW),
        Err(ConsentError::UnknownFolder)
    );
    // So no grant for a folder this device never registered can be inserted.
    let (mut other, _) = store_with_folder();
    assert!(other
        .insert(folder_grant(&unknown), "cns-unused", &context())
        .is_err());
}

#[test]
fn the_target_must_be_the_folder_itself_resolved_as_a_folder() {
    let (mut s, id) = store_with_folder();
    s.insert_fresh(folder_grant(&id), &context()).unwrap();
    let cmd = folder_command(&id, "files.list");
    // Not open, replaced or gone: the folder is missing.
    assert_eq!(
        s.check(&cmd, &folder_context(&id, Resolved::Missing)),
        Err(FailureCode::WrongResource)
    );
    // A desktop resolution of the folder's target is not the folder.
    assert_eq!(
        s.check(&cmd, &folder_context(&id, Resolved::Screen)),
        Err(FailureCode::WrongResource)
    );
    // A target other than the folder itself.
    let mut elsewhere = cmd.clone();
    elsewhere.target_id = TargetId::new("screen").unwrap();
    let mut ctx = context();
    ctx.target = TargetState {
        target_id: elsewhere.target_id.clone(),
        resolved: Resolved::Folder,
    };
    assert_eq!(s.check(&elsewhere, &ctx), Err(FailureCode::WrongResource));
    // Another folder's target.
    let other_folder = {
        let mut t = GrantStore::new();
        let w = t.consent_window().unwrap();
        t.register_folder(&w, &owner(), picked(2), NOW).unwrap()
    };
    let mut other = cmd.clone();
    other.target_id = TargetId::new(other_folder.resource().as_str()).unwrap();
    assert_eq!(
        s.check(&other, &folder_context(&other_folder, Resolved::Folder)),
        Err(FailureCode::WrongResource)
    );
    // A desktop grant never resolves a folder.
    let mut desktop = context();
    desktop.target = TargetState {
        target_id: TargetId::new("screen").unwrap(),
        resolved: Resolved::Folder,
    };
    let mut s2 = GrantStore::new();
    s2.insert_fresh(grant(), &context()).unwrap();
    assert_eq!(
        s2.check(&command(), &desktop),
        Err(FailureCode::WrongResource)
    );
}

#[test]
fn revoke_and_device_stop_end_a_folder_grant() {
    let (mut s, id) = store_with_folder();
    s.insert_fresh(folder_grant(&id), &context()).unwrap();
    let cmd = folder_command(&id, "files.write");
    let ctx = folder_context(&id, Resolved::Folder);
    assert!(s.admit(&cmd).is_ok());
    s.stop_device();
    assert_eq!(s.admit(&cmd).err(), Some(FailureCode::Stopped));
    assert_eq!(s.check(&cmd, &ctx).err(), Some(FailureCode::GrantRevoked));
    // The folder stays registered: it names a folder and grants nothing.
    assert!(s.folder(&id, &owner()).is_some());
}

#[test]
fn the_registry_survives_restarts_including_unclean_ones() {
    let journal = Arc::new(MemoryJournal::new());
    let (mut s, _) = GrantStore::open(journal.clone(), NOW).unwrap();
    let window = s.consent_window().unwrap();
    let id = s
        .register_folder(&window, &owner(), picked(1), NOW)
        .unwrap();
    // Recorded at once, before the id was returned.
    assert!(journal
        .load()
        .unwrap()
        .iter()
        .any(|r| matches!(r, JournalRecord::Folder { folder_id, .. } if *folder_id == id)));
    drop(s);
    // Unclean: no clean shutdown. Consents are forgotten, folders kept.
    let (s, outcome) = GrantStore::open(journal.clone(), NOW + 1).unwrap();
    assert_eq!(outcome, LoadOutcome::NotShutDownCleanly);
    assert_eq!(s.folder(&id, &owner()), Some(&picked(1)));
    let mut s = s;
    s.shutdown(NOW + 2).unwrap();
    let (s, outcome) = GrantStore::open(journal, NOW + 3).unwrap();
    assert_eq!(outcome, LoadOutcome::Clean);
    assert_eq!(s.folder(&id, &owner()), Some(&picked(1)));
}

#[test]
fn a_full_registry_drops_the_oldest_folder_not_in_use() {
    let journal = Arc::new(MemoryJournal::new());
    let (mut s, _) = GrantStore::open(journal.clone(), NOW).unwrap();
    let window = s.consent_window().unwrap();
    let ids: Vec<FolderId> = (0..MAX_FOLDERS as u64)
        .map(|n| {
            s.register_folder(&window, &owner(), picked(n), NOW)
                .unwrap()
        })
        .collect();
    // The oldest is in use by a grant, so the second oldest goes.
    s.insert_fresh(folder_grant(&ids[0]), &context()).unwrap();
    let new = s
        .register_folder(&window, &owner(), picked(1000), NOW)
        .unwrap();
    assert!(s.folder(&ids[0], &owner()).is_some());
    assert!(s.folder(&ids[1], &owner()).is_none());
    assert!(s.folder(&new, &owner()).is_some());
    // The drop is recorded, so a restart does not bring it back.
    drop(s);
    let (s, _) = GrantStore::open(journal, NOW + 1).unwrap();
    assert!(s.folder(&ids[1], &owner()).is_none());
    assert!(s.folder(&new, &owner()).is_some());
}

#[test]
fn a_registry_full_of_folders_in_use_keeps_no_more() {
    let mut s = GrantStore::new();
    let window = s.consent_window().unwrap();
    for n in 0..MAX_FOLDERS as u64 {
        let id = s
            .register_folder(&window, &owner(), picked(n), NOW)
            .unwrap();
        let mut g = folder_grant(&id);
        g.grant_id = dewee_device_protocol::GrantId::new(format!("grant-f{n}")).unwrap();
        s.insert_fresh(g, &context()).unwrap();
    }
    assert_eq!(
        s.register_folder(&window, &owner(), picked(1000), NOW),
        Err(ConsentError::TooMany)
    );
}

#[test]
fn a_journal_that_cannot_record_the_folder_keeps_nothing() {
    let journal = Arc::new(MemoryJournal::new());
    let (mut s, _) = GrantStore::open(journal.clone(), NOW).unwrap();
    let window = s.consent_window().unwrap();
    journal.fail_writes(true);
    assert_eq!(
        s.register_folder(&window, &owner(), picked(1), NOW),
        Err(ConsentError::NotRecorded)
    );
    journal.fail_writes(false);
    let id = s
        .register_folder(&window, &owner(), picked(1), NOW)
        .unwrap();
    assert!(s.folder(&id, &owner()).is_some());
}

#[test]
fn a_folder_belongs_to_the_person_who_picked_it() {
    let (mut s, id) = store_with_folder();
    let someone_else = FolderOwner {
        tenant_id: grant().tenant_id,
        principal_id: dewee_device_protocol::PrincipalId::new("user-2").unwrap(),
    };
    assert_eq!(s.folder(&id, &someone_else), None);
    // A grant naming it for another person is refused.
    let mut theirs = folder_grant(&id);
    theirs.principal_id = someone_else.principal_id.clone();
    let mut ctx = context();
    ctx.principal_id = someone_else.principal_id.clone();
    assert_eq!(
        s.insert_fresh(theirs, &ctx),
        Err(GrantError::Refused(FailureCode::WrongResource))
    );
    // The same folder picked by them is theirs, under another id.
    let window = s.consent_window();
    assert!(window.is_none(), "the window was taken once");
    let mut t = GrantStore::new();
    let w = t.consent_window().unwrap();
    let mine = t.register_folder(&w, &owner(), picked(1), NOW).unwrap();
    let theirs = t
        .register_folder(&w, &someone_else, picked(1), NOW)
        .unwrap();
    assert_ne!(mine, theirs);
    assert_eq!(
        t.register_folder(&w, &someone_else, picked(1), NOW)
            .unwrap(),
        theirs
    );
}
