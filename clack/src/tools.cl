// The todo array is ordered and its 1-based IDs are stable until clear/replace/init.
// Full UltraPlan / Steak Pi parity: multi-phase plans (phases/list), init, view,
// add, append, start, done, block (+reason), unblock, drop, update, remove/rm,
// bulk items array, and unique prefix task matching.
use crate::j::Blank;

fn norm_status(raw: String) -> String {
    let s = raw.trim_c().to_lower();
    if s == "done" || s == "completed" { return "done"; }
    if s == "in_progress" || s == "active" || s == "working" { return "in_progress"; }
    if s == "blocked" { return "blocked"; }
    if s == "dropped" || s == "cancelled" || s == "canceled" { return "dropped"; }
    "pending"
}

fn status_code(status: String) -> i64 {
    let s = norm_status(status);
    if s == "in_progress" { return core::todo_status_bound(1); }
    if s == "done" { return core::todo_status_bound(2); }
    if s == "blocked" { return core::todo_status_bound(3); }
    if s == "dropped" { return core::todo_status_bound(4); }
    core::todo_status_bound(0)
}

fn phase(task: &Json) -> i64 {
    let c = status_code(j::text(task,"status"));
    if c == 2 || c == 4 { return 2; }
    if c == 1 { return 1; }
    0
}

pub fn open_count(tasks: &Json) -> i64 {
    let mut count: i64 = 0;
    let mut i: usize = 0;
    while i < tasks.len() {
        let entry = j::item(tasks,i);
        if phase(&entry) < 2 { count = count + 1; }
        i = i + 1;
    }
    count
}

// Lower-case words with single spaces around each, so that a phrase is found only as whole words. A number below zero is no number.
fn plain_words(raw: String) -> String {
    let low = raw.to_lower();
    let b = low.as_bytes();
    let mut out = String::from(" ");
    let mut i: usize = 0;
    while i < b.len() {
        let c = b[i] as i64;
        let digit = c >= 48 && c <= 57;
        if (c >= 97 && c <= 122) || digit || c == 58 { out.push_str(low.slice(i,i + 1)); }
        else if c == 45 && out.ends_with(" ") && i + 1 < b.len() && (b[i + 1] as i64) >= 48 && (b[i + 1] as i64) <= 57 { out.push_str("x"); }
        else if !out.ends_with(" ") { out.push_str(" "); }
        i = i + 1;
    }
    if !out.ends_with(" ") { out.push_str(" "); }
    out
}

fn says(words: String, phrases: String) -> bool {
    let list = phrases.split("|");
    let mut i: usize = 0;
    while i < list.len() {
        if words.contains(format!(" {} ",list[i])) { return true; }
        i = i + 1;
    }
    false
}

fn whole(s: String) -> i64 {
    let b = s.as_bytes();
    if b.len() == 0 || b.len() > 9 { return -1; }
    let mut i: usize = 0;
    while i < b.len() {
        if (b[i] as i64) < 48 || (b[i] as i64) > 57 { return -1; }
        i = i + 1;
    }
    s.parse_i64().unwrap_or(-1)
}

// A length of time, a clock time, a date or the number of a process: something that shows when the wait ends.
fn tells_when(words: String) -> bool {
    let units = "s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|day|days";
    let w = words.trim_c().split(" ");
    let mut i: usize = 0;
    while i < w.len() {
        let n = whole(w[i].clone());
        let next = if i + 1 < w.len() { w[i + 1].clone() } else { String::new() };
        if n > 0 && next != "" && says(format!(" {} ",next),units) { return true; }
        if w[i] == "pid" && whole(next.replace(":","")) > 0 { return true; }
        if n >= 1000 && n <= 9999 && i + 2 < w.len() {
            let month = whole(next);
            let day = whole(w[i + 2].clone());
            if month >= 1 && month <= 12 && day >= 1 && day <= 31 { return true; }
        }
        let clock = w[i].split(":");
        if clock.len() == 2 || clock.len() == 3 {
            let hour = whole(clock[0].clone());
            let minute = whole(clock[1].clone());
            if hour >= 0 && hour <= 23 && clock[1].len() == 2 && minute >= 0 && minute <= 59 { return true; }
        }
        // 71h, 30min
        let mut k: usize = 0;
        let b = w[i].as_bytes();
        while k < b.len() && (b[k] as i64) >= 48 && (b[k] as i64) <= 57 { k = k + 1; }
        if k > 0 && k < b.len() && whole(w[i].slice(0,k)) > 0 && says(format!(" {} ",w[i].slice(k,b.len())),units) { return true; }
        i = i + 1;
    }
    false
}

// Can the model do nothing about this but wait? A sign-in, an approval or a payment is for a person; a limit counts only with
// the time it ends. The Node.js version has the same rule in src/finish-guard.js.
fn waits_outside(reason: String) -> bool {
    let w = plain_words(reason);
    if says(w.clone(),"2fa|two factor|otp|verification code|credential|credentials|password|api key|token expired|missing token|login|log in|sign in|payment|billing|spend|paid route|legal|sign off|signoff|approval card|operator approval|operator confirmation|user approval|user confirmation|confirmation required|confirmation needed|confirmation from|approval required|approval needed|approval from|awaiting approval|awaiting confirmation|he confirms|she confirms|they confirm|user confirms|operator confirms|client confirms|consent|physical|hardware") { return true; }
    let limits = "rate limit|rate limited|rate limiting|cooldown|external wait|external pacing|pacing window|scheduled window|external job|running detached|out of quota|over quota|quota reached|quota exceeded|quota exhausted|quota used up|quota reset|quota resets|quota returns|usage limit|limit reset|limit resets".split("|");
    let mut found = w.contains(" detached ") && says(w.clone(),"running|job|capture|worker");
    let mut i: usize = 0;
    while i < limits.len() {
        let l = limits[i].clone();
        if says(w.clone(),format!("no {}|not {}|without {}|none {}",l,l,l,l)) { return false; }
        if w.contains(format!(" {} ",l)) { found = true; }
        i = i + 1;
    }
    if says(w.clone(),"no detached|not detached|without detached|no eta|no pid|no retry|no time|no window|unknown eta|unknown pid|unknown retry|unknown time|eta unknown|eta: unknown|eta is unknown|eta tbd|eta: tbd|eta none|eta: none|eta n a|eta: n a|pid unknown|pid: unknown|pid none|pid: none|retry at unknown|retry at: unknown|retry after unknown|retry after: unknown") { return false; }
    let dependency = says(w.replace(":",""),"gpu contention|gpu busy|gpu is busy|external dependency|external wait|waiting on dependency|blocked on dependency|depends on");
    if dependency && says(w.clone(),"resume when|resume after|until|once|when free|when available") { return true; }
    (found || dependency) && tells_when(w)
}

// Rewording a reason (for example, the age of a pending job) is not progress.
pub fn guard_key(tasks: &Json) -> String {
    let rows = j::arr();
    let mut i: usize = 0;
    while i < tasks.len() {
        let task = j::item(tasks,i);
        task.remove("reason");
        rows.push(task);
        i = i + 1;
    }
    j::dump(&rows)
}

fn is_unfinished(entry: &Json) -> bool {
    phase(entry) < 2 && !(norm_status(j::text(entry,"status")) == "blocked" && waits_outside(j::text(entry,"reason")))
}

/// The tasks a turn may not end with: all open ones but those that wait for something outside.
pub fn unfinished_tasks(tasks: &Json) -> Json {
    let out = j::arr();
    let mut i: usize = 0;
    while i < tasks.len() {
        let entry = j::item(tasks,i);
        if is_unfinished(&entry) { out.push(entry); }
        i = i + 1;
    }
    out
}

pub fn unfinished_count(tasks: &Json) -> i64 {
    unfinished_tasks(tasks).len() as i64
}

#[test]
fn a_blocked_task_may_wait_only_for_something_outside() {
    assert!(waits_outside("External: both listening models are out of quota for about 71 h from 2026-12-23."));
    assert!(waits_outside("rate-limited, retry at 14:00"));
    assert!(waits_outside("Quota resets in 70h"));
    assert!(waits_outside("detached build is running, pid 4312"));
    assert!(waits_outside("needs a 2FA code"));
    assert!(waits_outside("GPU contention; resume when the GPU is free"));
    assert!(waits_outside("external dependency: resume after the job completes"));
    assert!(!waits_outside("depends on tests"));
    let a = j::parse_json(r#"[{"task":"check","status":"blocked","reason":"waiting 2m"}]"#);
    let b = j::parse_json(r#"[{"task":"check","status":"blocked","reason":"waiting 3m"}]"#);
    assert_eq!(guard_key(&a),guard_key(&b));
    assert!(j::dump(&a).contains("waiting 2m"));
    assert!(waits_outside("waiting for operator approval"));
    assert!(!waits_outside(""));
    assert!(!waits_outside("circular import in module x"));
    assert!(!waits_outside("out of quota"));
    assert!(!waits_outside("not out of quota, 3 hours of work left"));
    assert!(!waits_outside("rate limited, retry in 0 minutes"));
    assert!(!waits_outside("rate limited, retry in -5 minutes"));
    assert!(!waits_outside("cooldown, ETA: unknown, tried 3 hours"));
    assert!(!waits_outside("tests fail since 14:00 — résumé"));
}

fn push_todo_item(out: &Json, raw: &Json, phase_title: String, cap: usize) {
    if out.len() >= cap { return; }
    let mut t = j::text(raw,"task");
    if t == "" { t = j::text(raw,"text"); }
    if t == "" { t = j::text(raw,"content"); }
    if t == "" { t = j::text(raw,"title"); }
    if raw.is_str() { t = raw.as_str(); }
    if t.trim_c() == "" { return; }
    let entry = j::obj();
    entry.set("id",j::num((out.len() as i64) + 1));
    j::put(&entry,"task",t);
    let st = norm_status(j::text(raw,"status"));
    j::put(&entry,"status",st.clone());
    let reason = j::text(raw,"reason").trim_c();
    if st == "blocked" && reason != "" { j::put(&entry,"reason",reason); }
    let mut ph = phase_title;
    if ph == "" { ph = j::text(raw,"phase"); }
    if ph != "" { j::put(&entry,"phase",ph); }
    out.push(entry);
}

fn ensure_one_active(tasks: Json) -> Json {
    let mut has_active = false;
    let mut i: usize = 0;
    while i < tasks.len() {
        let entry = j::item(&tasks,i);
        if norm_status(j::text(&entry,"status")) == "in_progress" { has_active = true; }
        i = i + 1;
    }
    if has_active { return tasks; }
    let out = j::arr();
    let mut promoted = false;
    i = 0;
    while i < tasks.len() {
        let entry = j::item(&tasks,i);
        if !promoted && norm_status(j::text(&entry,"status")) == "pending" {
            j::put(&entry,"status","in_progress");
            promoted = true;
        }
        out.push(entry);
        i = i + 1;
    }
    out
}

fn same_plan_items(cur: &Json, cand: &Json) -> bool {
    if !cur.is_array() || cur.len() != cand.len() || cur.len() == 0 { return false; }
    let mut i: usize = 0;
    while i < cur.len() {
        let a = j::item(cur,i);
        let b = j::item(cand,i);
        if j::text(&a,"task") != j::text(&b,"task") || j::text(&a,"phase") != j::text(&b,"phase") { return false; }
        i = i + 1;
    }
    true
}

fn phase_items(ph: &Json) -> Json {
    if ph.get("items").is_array() { return j::field(ph,"items"); }
    j::field(ph,"tasks")
}

fn todo_replace_phases(root: &Json, phases: &Json, auto_activate: bool, result: &Json) {
    let mut replaced = j::arr();
    let cap: usize = 200;
    let mut pi: usize = 0;
    while pi < phases.len() && replaced.len() < cap {
        let ph = j::item(phases,pi);
        let mut ptitle = j::text(&ph,"title");
        if ptitle == "" { ptitle = j::text(&ph,"name"); }
        if ptitle == "" { ptitle = j::text(&ph,"phase"); }
        let items = phase_items(&ph);
        if items.is_array() {
            let mut ii: usize = 0;
            while ii < items.len() && replaced.len() < cap {
                let it = j::item(&items,ii);
                push_todo_item(&replaced,&it,ptitle.clone(),cap);
                ii = ii + 1;
            }
        }
        pi = pi + 1;
    }
    if auto_activate {
        if replaced.len() == 0 {
            j::put(result,"content","todo: init requires at least one valid task in todos or phases[].items; example: {\"action\":\"init\",\"todos\":[{\"task\":\"Check build\"}]}");
            result.set("is_error",j::flag(true));
            return;
        }
        let existing = j::field(root,"todos");
        if same_plan_items(&existing,&replaced) {
            j::put(result,"content",j::dump(&existing));
            return;
        }
        replaced = ensure_one_active(replaced);
    }
    j::put(result,"content",j::dump(&replaced));
    root.set("todos",replaced);
}

fn todo_replace(root: &Json, args: &Json, auto_activate: bool, result: &Json) {
    if args.get("phases").is_array() {
        let ph = j::field(args,"phases");
        todo_replace_phases(root,&ph,auto_activate,result);
        return;
    }
    if args.get("list").is_array() {
        let ph = j::field(args,"list");
        todo_replace_phases(root,&ph,auto_activate,result);
        return;
    }
    let incoming = j::field(args,"todos");
    let mut replaced = j::arr();
    let cap: usize = 200;
    let mut r: usize = 0;
    while r < incoming.len() && replaced.len() < cap {
        let item = j::item(&incoming,r);
        push_todo_item(&replaced,&item,"",cap);
        r = r + 1;
    }
    if auto_activate {
        if replaced.len() == 0 {
            j::put(result,"content","todo: init requires at least one valid task in todos or phases[].items; example: {\"action\":\"init\",\"todos\":[{\"task\":\"Check build\"}]}");
            result.set("is_error",j::flag(true));
            return;
        }
        let existing = j::field(root,"todos");
        if same_plan_items(&existing,&replaced) {
            j::put(result,"content",j::dump(&existing));
            return;
        }
        replaced = ensure_one_active(replaced);
    }
    j::put(result,"content",j::dump(&replaced));
    root.set("todos",replaced);
}

// Resolve task by id, exact task name, or unique case-sensitive prefix (UltraPlan semantics).
// Returns matched 0-based index, -1 if not found, -2 if ambiguous prefix.
fn resolve_task_idx(tasks: &Json, id: i64, label: String) -> i64 {
    if id > 0 {
        let mut i: usize = 0;
        while i < tasks.len() {
            if j::int(&j::item(tasks,i),"id") == id { return i as i64; }
            i = i + 1;
        }
        return -1;
    }
    let q = label.trim_c();
    if q == "" { return -1; }
    let mut i: usize = 0;
    while i < tasks.len() {
        if j::text(&j::item(tasks,i),"task") == q { return i as i64; }
        i = i + 1;
    }
    let mut hit: i64 = -1;
    let mut count: i64 = 0;
    i = 0;
    while i < tasks.len() {
        if j::text(&j::item(tasks,i),"task").starts_with(q.clone()) {
            hit = i as i64;
            count = count + 1;
        }
        i = i + 1;
    }
    if count == 1 { return hit; }
    if count > 1 { return -2; }
    -1
}

fn update_task_entry(entry: &Json, op: String, id: i64, label: String, new_status: String, reason: String) -> bool {
    if op == "start" || op == "done" {
        let cur_st = norm_status(j::text(entry,"status"));
        if op == "start" && (cur_st == "dropped" || cur_st == "blocked") {
            j::put(entry,"status","in_progress");
            j::put(entry,"reason","");
            return true;
        }
        let current = phase(entry);
        let target = if op == "done" { 2 } else { 1 };
        if current >= 0 && current <= 2 && target >= 0 && target <= 2 {
            let state = core::transition(current,target);
            if state == 2 { j::put(entry,"status","done"); }
            else { j::put(entry,"status","in_progress"); }
            return true;
        }
    }
    if op == "block" {
        j::put(entry,"status","blocked");
        if reason.trim_c() != "" { j::put(entry,"reason",reason.trim_c()); }
        return true;
    }
    if op == "unblock" {
        j::put(entry,"status","pending");
        j::put(entry,"reason","");
        return true;
    }
    if op == "drop" {
        j::put(entry,"status","dropped");
        j::put(entry,"reason","");
        return true;
    }
    if op == "update" {
        if new_status != "" { j::put(entry,"status",norm_status(new_status)); }
        if label.trim_c() != "" && id > 0 { j::put(entry,"task",label); }
        if reason.trim_c() != "" { j::put(entry,"reason",reason.trim_c()); }
        return true;
    }
    false
}

fn is_mut_op(op: String) -> bool {
    op == "remove" || op == "rm" || op == "start" || op == "done" || op == "block" || op == "unblock" || op == "drop" || op == "update"
}

fn todo_push_new(next: &Json, max_id: i64, label: String, new_status: String, ph: String) {
    let entry = j::obj();
    let count = next.len() as i64;
    let next_id = if max_id >= count { max_id + 1 } else { count + 1 };
    entry.set("id",j::num(next_id));
    j::put(&entry,"task",label);
    j::put(&entry,"status",if new_status != "" { norm_status(new_status) } else { "pending" });
    if ph != "" { j::put(&entry,"phase",ph); }
    next.push(entry);
}

fn todo_apply_op(tasks: &Json, op: String, id: i64, label: String, new_status: String, ph: String, reason: String, demote_other_active: bool) -> Json {
    let mut next = j::arr();
    let mut ok = op == "list" || op == "view" || op == "clear";
    let mut max_id: i64 = 0;
    let is_rm = op == "remove" || op == "rm";
    let target_idx = if is_mut_op(op.clone()) { resolve_task_idx(tasks,id,label.clone()) } else { -1 };
    let target_is_done = target_idx >= 0 && norm_status(j::text(&j::item(tasks,target_idx as usize),"status")) == "done";
    let mut promote = false;

    let mut i: usize = 0;
    while i < tasks.len() {
        let entry = j::item(tasks,i);
        let eid = j::int(&entry,"id");
        if eid > max_id { max_id = eid; }
        let is_hit = target_idx >= 0 && (i as i64) == target_idx;
        let was_active = norm_status(j::text(&entry,"status")) == "in_progress";
        if is_rm && is_hit {
            if was_active { promote = true; }
            ok = true;
        } else {
            if is_hit {
                if update_task_entry(&entry,op.clone(),id,label.clone(),new_status.clone(),reason.clone()) {
                    ok = true;
                    if (was_active && (op == "done" || op == "block" || op == "drop")) || op == "unblock" { promote = true; }
                }
            } else if op == "start" && demote_other_active && target_idx >= 0 && !target_is_done && was_active {
                j::put(&entry,"status","pending");
            }
            if op != "clear" { next.push(entry); }
        }
        i = i + 1;
    }
    if (op == "add" || op == "append") && label.trim_c() != "" {
        todo_push_new(&next,max_id,label,new_status,ph);
        ok = true;
    }
    if promote { next = ensure_one_active(next); }
    let out = j::obj();
    out.set("ok",j::flag(ok));
    out.set("next",next);
    out
}

// Why a call on one task was refused, in words that say what to send instead.
fn refusal(tasks: &Json, op: String, id: i64, label: String) -> String {
    let name = label.trim_c();
    if op == "add" || op == "append" { return format!("todo: {} needs a title, in task or items",op); }
    if op == "init" || op == "replace" { return format!("todo: {} needs the tasks, in phases, list, todos or items",op); }
    if !is_mut_op(op.clone()) {
        return format!("todo: there is no op \"{}\"; use init/replace (phases/list/todos), add, append, start, done, block, unblock, drop, update, remove/rm, list/view or clear",op);
    }
    if id == 0 && name == "" { return format!("todo: {} needs the id or the title of a task, in id, task or items",op); }
    if resolve_task_idx(tasks,id,label.clone()) == -2 { return format!("todo: more than one task starts with \"{}\"; use its id",name); }
    format!("todo: there is no task \"{}\"; op list shows the tasks and their ids",if id != 0 { id.to_string() } else { name })
}

// What a change to the list did. The whole list again after every step costs tokens and says nothing new.
fn changes(before: &Json, after: &Json) -> Json {
    let changed = j::arr();
    let out = j::obj();
    let mut keys = "task status reason phase".split(" ");
    let mut done: i64 = 0;
    let mut i: usize = 0;
    while i < after.len() {
        let now = j::item(after,i);
        let at = resolve_task_idx(before,j::int(&now,"id"),"");
        let mut same = at >= 0;
        let mut k: usize = 0;
        while same && k < keys.len() {
            let was = j::item(before,at as usize);
            same = j::text(&was,keys[k].clone()) == j::text(&now,keys[k].clone());
            k = k + 1;
        }
        if !same { changed.push(j::copy(&now)); }
        let status = norm_status(j::text(&now,"status"));
        if status == "done" { done = done + 1; }
        if status == "in_progress" && !out.has("active") {
            let active = j::obj();
            active.set("id",j::num(j::int(&now,"id")));
            j::put(&active,"task",j::text(&now,"task"));
            out.set("active",active);
        }
        i = i + 1;
    }
    i = 0;
    while i < before.len() {
        let id = j::int(&j::item(before,i),"id");
        if resolve_task_idx(after,id,"") < 0 {
            let gone = j::obj();
            gone.set("id",j::num(id));
            gone.set("removed",j::flag(true));
            changed.push(gone);
        }
        i = i + 1;
    }
    out.set("changed",changed);
    out.set("open",j::num(open_count(after)));
    out.set("done",j::num(done));
    out
}

// The fields of a refused call, with those of the first entry of each list. Never what stands in them.
fn received(args: &Json) -> String {
    if !args.is_object() || args.len() == 0 { return "no fields"; }
    let keys = args.keys();
    let mut out = String::new();
    let mut i: usize = 0;
    while i < keys.len() && i < 12 {
        let value = j::field(args,keys[i].clone());
        let mut shown = store::preview(tui_chrome::clean_single(keys[i].clone()),40);
        if value.is_array() {
            let first = if value.len() > 0 { j::item(&value,0) } else { j::arr() };
            let mut inner = String::new();
            if first.is_object() {
                let names = first.keys();
                let mut n: usize = 0;
                while n < names.len() && n < 8 { inner.push_str(format!("{}{}",if n > 0 { ", " } else { "" },store::preview(tui_chrome::clean_single(names[n].clone()),40))); n = n + 1; }
            }
            shown = if value.len() == 0 { format!("{} (empty)",shown) } else if inner != "" { format!("{} [{}]",shown,inner) } else { shown };
        }
        out.push_str(format!("{}{}",if i > 0 { ", " } else { "" },shown));
        i = i + 1;
    }
    out
}

fn todo(root: &Json, args: &Json, result: &Json) {
    // The steps below move fields around, and the error is to name what came.
    let got = received(args);
    // A copy of its own: the steps below change entries in place.
    let before = j::parse_json(j::dump(&j::field(root,"todos")));
    let op = todo_step(root,args,result);
    if j::truth(result,"is_error") { j::put(result,"content",format!("{} (received: {})",j::text(result,"content"),got)); }
    if !j::truth(result,"is_error") && (op == "add" || op == "append" || is_mut_op(op)) {
        j::put(result,"content",j::dump(&changes(&before,&j::field(root,"todos"))));
    }
}

// Carries the call out and says which operation it was.
fn todo_step(root: &Json, args: &Json, result: &Json) -> String {
    let mut op = j::text(args,"op");
    if op == "" { op = j::text(args,"action"); }
    if op == "set" || op == "write" || op == "reset" || op == "overwrite" {
        if args.get("phases").is_array() || args.get("todos").is_array() || args.get("list").is_array() || args.get("items").is_array() || args.get("tasks").is_array() {
            op = String::from("replace");
        } else {
            op = String::from("update");
        }
    }
    if op == "" || op == "init" || op == "replace" {
        if args.get("tasks").is_array() && !args.get("items").is_array() { args.set("items",j::field(args,"tasks")); }
    }
    if op == "" && (args.get("phases").is_array() || args.get("todos").is_array() || args.get("list").is_array()) { op = "replace"; }
    if args.get("items").is_array() && !args.get("phases").is_array() && !args.get("todos").is_array() && !args.get("list").is_array() {
        // Phases under the wrong name, and titles without an op: they start the list, or go on it when there is one.
        let first = j::item(&j::field(args,"items"),0);
        let phased = phase_items(&first).is_array();
        if op == "" { op = if phased || j::field(root,"todos").len() == 0 { "init" } else { "add" }; }
        if (op == "replace" || op == "init") && phased { args.set("phases",j::field(args,"items")); }
    }
    // A plain list of titles starts a list too.
    if (op == "replace" || op == "init") && args.get("items").is_array() && !args.get("phases").is_array() && !args.get("todos").is_array() && !args.get("list").is_array() {
        args.set("todos",j::field(args,"items"));
    }
    if (op == "replace" || op == "init") && (args.get("phases").is_array() || args.get("todos").is_array() || args.get("list").is_array()) {
        todo_replace(root,args,op == "init",result);
        return op;
    }
    // A list for any other op is a batch, whatever it is called.
    let mut other = "todos list tasks".split(" ");
    let mut oi: usize = 0;
    while oi < other.len() && !args.get("items").is_array() && op != "clear" && op != "list" && op != "view" {
        if args.get(other[oi].clone()).is_array() { args.set("items",j::field(args,other[oi].clone())); }
        oi = oi + 1;
    }
    // ids is a batch of IDs only, never a list of titles or tasks to create.
    if is_mut_op(op.clone()) && !args.get("items").is_array() && args.get("ids").is_array() {
        let ids = j::field(args,"ids");
        let items = j::arr();
        let mut i: usize = 0;
        while i < ids.len() {
            let item = j::obj();
            item.set("id",j::item(&ids,i));
            items.push(item);
            i = i + 1;
        }
        args.set("items",items);
    }
    let mut cur = j::field(root,"todos");
    let reason = j::text(args,"reason");
    let ph = j::text(args,"phase");
    let new_status = j::text(args,"status");

    // Bulk items array support (UltraPlan parity: append/done/start/block/unblock/drop/rm with items:[...])
    if args.get("items").is_array() && op != "clear" && op != "list" && op != "view" {
        let items = j::field(args,"items");
        if items.len() == 0 {
            j::put(result,"content","todo: items array must be non-empty");
            result.set("is_error",j::flag(true));
            return op;
        }
        let mut bi: usize = 0;
        let mut why = String::new();
        while bi < items.len() {
            let it = j::item(&items,bi);
            let mut lbl = if it.is_str() { it.as_str() } else { j::text(&it,"task") };
            let mut names = "text content title".split(" ");
            let mut ni: usize = 0;
            while lbl == "" && ni < names.len() { lbl = j::text(&it,names[ni].clone()); ni = ni + 1; }
            // What an item says about itself counts before what the call says about all of them.
            let own_status = j::text(&it,"status");
            let own_phase = j::text(&it,"phase");
            let own_reason = j::text(&it,"reason");
            let cur_snap = j::copy(&cur);
            let mut iid = if it.is_int() { it.as_i64() } else { j::int(&it,"id") };
            if iid == 0 { iid = j::text(&it,"id").parse_i64().unwrap_or(0); }
            // "3" means task 3 when there is one.
            let named = if it.is_str() && is_mut_op(op.clone()) { lbl.trim_c().parse_i64().unwrap_or(0) } else { 0 };
            if named > 0 && resolve_task_idx(&cur,named,"") >= 0 { iid = named; lbl = ""; }
            let step = todo_apply_op(&cur_snap,op.clone(),iid,lbl.clone(),if own_status != "" { own_status } else { new_status.clone() },if own_phase != "" { own_phase } else { ph.clone() },if own_reason != "" { own_reason } else { reason.clone() },bi == 0);
            if !j::truth(&step,"ok") { why = refusal(&cur_snap,op.clone(),iid,lbl); break; }
            let step_next = j::field(&step,"next");
            cur = j::parse_json(j::dump(&step_next));
            bi = bi + 1;
        }
        if why == "" {
            j::put(result,"content",j::dump(&cur));
            root.set("todos",cur);
            return op;
        }
        j::put(result,"content",format!("{}. Nothing changed.",why));
        result.set("is_error",j::flag(true));
        return op;
    }

    let mut label = j::text(args,"task");
    if label == "" { label = j::text(args,"text"); }
    if label == "" { label = j::text(args,"title"); }
    let mut id = j::int(args,"id");
    if id == 0 { id = j::text(args,"id").parse_i64().unwrap_or(0); }
    let res = todo_apply_op(&cur,op.clone(),id,label.clone(),new_status,ph,reason,true);
    if j::truth(&res,"ok") {
        let next = j::field(&res,"next");
        j::put(result,"content",j::dump(&next));
        root.set("todos",next);
    } else {
        j::put(result,"content",refusal(&cur,op.clone(),id,label));
        result.set("is_error",j::flag(true));
    }
    op
}

pub fn raw_command(args: &Json) -> String {
    let cmd = j::text(args,"command");
    if cmd != "" { return cmd; }
    let alt = j::text(args,"cmd");
    if alt != "" { return alt; }
    j::text(args,"script")
}

fn use_pipes(cfg: &Json) -> bool {
    j::text(cfg,"bridge_cancel") != "" || j::env("GAUSS_WORKER") == "1"
}

fn command(cfg: &Json, args: &Json) -> String {
    // Worker and bridge shells already go through spawn_pipe. For run_batch,
    // redirect stdin before the exec; heredocs can still override it in bash.
    let bin = shell::program(cfg);
    let prefix = if bin != "" && !use_pipes(cfg) {
        format!("{} --batch-shell ",shell_quote(bin))
    } else { String::new() };
    let clack_dir = j::text(cfg,"clack-bin-dir");
    let path_setup = if clack_dir != "" {
        format!("PATH=\"${{PATH:+$PATH:}}\"{}; export PATH; ", shell_quote(clack_dir))
    } else { String::new() };
    let quiet_env = "PAGER=\"${PAGER:-cat}\"; GIT_PAGER=\"${GIT_PAGER:-cat}\"; MANPAGER=\"${MANPAGER:-cat}\"; PIP_PROGRESS_BAR=\"${PIP_PROGRESS_BAR:-off}\"; TQDM_DISABLE=\"${TQDM_DISABLE:-1}\"; export PAGER GIT_PAGER MANPAGER PIP_PROGRESS_BAR TQDM_DISABLE; ";
    let sh = if store::can_run(String::from("/bin/bash")) { "/bin/bash --noprofile --norc" } else { "/bin/sh" };
    format!("{}{}exec {}{} -c {} </dev/null",path_setup,quiet_env,prefix,sh,shell_quote(raw_command(args)))
}

// Replace invalid UTF-8 byte sequences and NUL bytes with U+FFFD (�) in O(N) time
// so binary tool output (e.g. `head -n 5 <binary>`) never breaks JSON parsing or kills Gauss.
fn utf8_width_bytes(b0: i64, b1: i64, b2: i64, b3: i64, rem: usize) -> usize {
    if b0 == 0 { return 0; }
    if b0 < 128 { return 1; }
    if b0 >= 194 && b0 <= 223 {
        if rem >= 2 && b1 >= 128 && b1 < 192 { return 2; }
        return 0;
    }
    if b0 >= 224 && b0 <= 239 {
        if rem < 3 || b1 < 128 || b1 >= 192 || b2 < 128 || b2 >= 192 { return 0; }
        if b0 == 224 && b1 < 160 { return 0; }
        if b0 == 237 && b1 >= 160 { return 0; }
        return 3;
    }
    if b0 >= 240 && b0 <= 244 {
        if rem < 4 || b1 < 128 || b1 >= 192 || b2 < 128 || b2 >= 192 || b3 < 128 || b3 >= 192 { return 0; }
        if b0 == 240 && b1 < 144 { return 0; }
        if b0 == 244 && b1 >= 144 { return 0; }
        return 4;
    }
    0
}

// The repaired text, or nothing when every byte is fine as it is.
fn repaired(b: &[u8]) -> Option<String> {
    let n = b.len();
    let mut out = String::new();
    let mut run: usize = 0;
    let mut i: usize = 0;
    while i < n {
        let b0 = b[i] as i64;
        if b0 > 0 && b0 < 128 {
            i = i + 1;
        } else {
            let b1 = if i + 1 < n { b[i + 1] as i64 } else { 0 };
            let b2 = if i + 2 < n { b[i + 2] as i64 } else { 0 };
            let b3 = if i + 3 < n { b[i + 3] as i64 } else { 0 };
            let w = utf8_width_bytes(b0, b1, b2, b3, n - i);
            if w > 0 {
                i = i + w;
            } else {
                if i > run { out.push_str(images::bytes_text(&b[run..i])); }
                out.push_str("�");
                i = i + 1;
                run = i;
            }
        }
    }
    if run == 0 { return None; }
    if n > run { out.push_str(images::bytes_text(&b[run..n])); }
    Some(out)
}

pub fn sanitize_utf8_lossy(raw: String) -> String {
    let fixed = repaired(raw.as_bytes());
    if fixed.is_some() { fixed.unwrap() } else { raw }
}

fn sanitize_bytes_lossy(b: &Vec<u8>) -> String {
    let fixed = repaired(&b[0..b.len()]);
    if fixed.is_some() { fixed.unwrap() } else { images::bytes_text(&b[0..b.len()]) }
}

#[test]
fn bytes_and_text_are_repaired_alike() {
    assert_eq!(sanitize_bytes_lossy(&"aé🙂\n".as_bytes().to_vec()), "aé🙂\n");
    // A byte that is no UTF-8, a NUL, and a character that the limit cut in two: one mark for each byte.
    let path = std::path::join(std::env::temp_dir(),format!("gauss-lossy-{}",std::time::monotonic_ns()));
    assert!(std::process::run_timeout("/bin/sh",vec![String::from("-c"),String::from("printf 'a\\377b\\000c\\360\\237\\231\\202' > \"$0\""),path.clone()],"/",5000).ok);
    let b = std::fs::read_range(path.clone(),0,7).unwrap();
    assert_eq!(sanitize_bytes_lossy(&b), "a\u{FFFD}b\u{FFFD}c\u{FFFD}\u{FFFD}");
    assert_eq!(sanitize_utf8_lossy(std::fs::read_to_string(path.clone()).unwrap_or("")), "a\u{FFFD}b\u{FFFD}c🙂");
    let _ = std::fs::remove_file(path);
}

// agy gives up on a call after three minutes.
fn hurried(provider: String) -> bool { provider == "agy" }

pub fn longest_call(provider: String) -> i64 { core::longest(hurried(provider)) }

fn time_limit(args: &Json, provider: String) -> i64 {
    let mut timeout = j::int(args,"timeout_ms");
    let seconds = j::int(args,"timeout_s");
    if timeout == 0 && seconds > 0 { timeout = if seconds > 600 { 600000 } else { seconds * 1000 }; }
    if timeout == 0 {
        let generic = j::int(args,"timeout");
        if generic > 0 {
            timeout = if generic > 3600 { generic } else if generic > 600 { 600000 } else { generic * 1000 };
        }
    }
    core::deadline(timeout,hurried(provider))
}

// Measure the escaped MCP text, not characters or the unescaped shell output.
pub fn bridge_bytes(text: String) -> usize { j::dump(&j::strval(text)).len() }

pub fn short_bridge(cfg: &Json) -> bool {
    j::truth(cfg,"bridge_mode") && j::text(cfg,"provider") == "agy"
}

// Collapse real terminal progress-bar runs (>=3 bare `\r` frames on a line) while preserving CRLF (`\r\n`)
// and short `\r` lines intact so nothing can be silently hidden.
pub fn collapse_cr(raw: String) -> String {
    if !raw.contains("\r") { return raw; }
    let lines = raw.split("\n");
    let mut out = String::new();
    let mut i: usize = 0;
    while i < lines.len() {
        if i > 0 { out.push_str("\n"); }
        let line = lines[i].clone();
        let has_crlf = line.ends_with("\r");
        let core_line = if has_crlf { line.slice(0,line.len() - 1) } else { line.clone() };
        if core_line.contains("\r") {
            let segs = core_line.split("\r");
            if segs.len() >= 4 {
                let mut k = segs.len();
                let mut picked = String::new();
                while k > 0 {
                    k = k - 1;
                    if segs[k] != "" { picked = segs[k].clone(); break; }
                }
                let dropped = segs.len() - 1;
                out.push_str(format!("[progress: {} frames collapsed] {}",dropped,picked));
                if has_crlf { out.push_str("\r"); }
            } else {
                out.push_str(line);
            }
        } else {
            out.push_str(line);
        }
        i = i + 1;
    }
    out
}

fn line_count(text: String) -> i64 {
    if text == "" { return 0; }
    let b = text.as_bytes();
    let mut n: i64 = 1;
    let mut i: usize = 0;
    while i < b.len() {
        if (b[i] as i64) == 10 && i + 1 < b.len() { n = n + 1; }
        i = i + 1;
    }
    n
}

// Keep 1/3 head + 2/3 tail on line boundaries (UTF-8 safe), preserving stack traces & test summaries at the tail.
fn head_line_cut(text: String, budget: usize) -> String {
    let raw = store::preview(text,budget);
    let b = raw.as_bytes();
    let mut i = b.len();
    let min_keep = budget / 2;
    while i > min_keep {
        i = i - 1;
        if (b[i] as i64) == 10 { return raw.slice(0,i + 1); }
    }
    raw
}

fn tail_line_cut(text: String, budget: usize) -> String {
    let raw = store::tail_preview(text,budget);
    let b = raw.as_bytes();
    let max_skip = budget / 2;
    let mut i: usize = 0;
    while i < b.len() && i < max_skip {
        if (b[i] as i64) == 10 { return raw.slice(i + 1,b.len()); }
        i = i + 1;
    }
    raw
}

fn format_truncated(raw: String, head_budget: usize, tail_budget: usize, note: String, file: String) -> String {
    let head = head_line_cut(raw.clone(),head_budget);
    let tail = tail_line_cut(raw.clone(),tail_budget);
    let omitted = if raw.len() > head.len() + tail.len() { raw.len() - head.len() - tail.len() } else { 0 };
    let total_lines = line_count(raw.clone());
    let head_lines = line_count(head.clone());
    let tail_lines = line_count(tail.clone());
    let first_omitted = if head == "" { 1 } else if head.ends_with("\n") { head_lines + 1 } else { head_lines };
    let tail_offset = if raw.len() >= tail.len() { raw.len() - tail.len() } else { 0 };
    let rb = raw.as_bytes();
    let tail_mid = tail_offset > 0 && tail_offset < rb.len() && (rb[tail_offset - 1] as i64) != 10;
    let last_raw = total_lines - tail_lines + (if tail_mid { 1 } else { 0 });
    let last_omitted = if last_raw < first_omitted { first_omitted } else { last_raw };
    let extra = if file != "" {
        format!(" (lines {}-{} of {}; grep -n or sed -n '{},{}p')",first_omitted,last_omitted,total_lines,first_omitted,last_omitted)
    } else {
        format!(" (lines {}-{} of {})",first_omitted,last_omitted,total_lines)
    };
    let lead = if head.ends_with("\n") || head == "" { "" } else { "\n" };
    format!("{}{}[... {} bytes omitted; {}]{}\n{}",head,lead,omitted,note,extra,tail)
}

// Include the retrieval note in the budget. Never split a Unicode scalar.
pub fn bridge_excerpt(text: String, note: String, budget: usize) -> String {
    let mut room = if budget > 64 { budget - 64 } else { 0 };
    if room > text.len() { room = text.len(); }
    while true {
        let head_room = room / 3;
        let tail_room = room - head_room;
        let body = format_truncated(text.clone(),head_room,tail_room,note.clone(),String::new());
        let size = bridge_bytes(body.clone());
        if size <= budget || room == 0 { return body; }
        room = room * budget / size;
    }
    ""
}

// Where a result that is too large for the model is kept whole: beside the conversation, or for a worker, which has none, in its
// own temporary folder. That one goes when the worker ends. "" when nothing may be kept.
fn keep_dir(cfg: &Json, worker: bool) -> String {
    let path = j::text(cfg,"session");
    if path != "" { return std::path::join(std::path::parent(path),"out"); }
    if worker { temp_dir(cfg) } else { "" }
}

fn temp_dir(cfg: &Json) -> String {
    let home = j::text(cfg,"run-dir");
    if home == "" || !store::private_folder(home.clone()) { return ""; }
    gc::claim(home.clone());
    std::path::join(home,"out")
}

fn keep_whole(cfg: &Json, dir: String, file: String, raw: String) -> bool {
    if dir == "" { return false; }
    if j::text(cfg,"session") == "" { return store::replace_private(file,raw); }
    std::fs::create_dir_all(dir).is_ok() && std::fs::write_atomic(file,raw).is_ok()
}

fn bash_result(cfg: &Json, result: &Json, out: &Json, turn: i64, index: usize, timeout_ms: i64, most: i64, short: bool) {
    bash_result_of(cfg,j::env("GAUSS_WORKER") == "1",result,out,turn,index,timeout_ms,most,short);
}

fn bash_result_of(cfg: &Json, worker: bool, result: &Json, out: &Json, turn: i64, index: usize, timeout_ms: i64, most: i64, short: bool) {
    let raw = sanitize_utf8_lossy(format!("{}{}",j::text(out,"stdout"),j::text(out,"stderr")));
    let shown = collapse_cr(raw.clone());
    let mut body = String::new();
    if shown.len() > 16384 || (short && bridge_bytes(shown.clone()) > 8200) {
        let dir = keep_dir(cfg,worker);
        let file = std::path::join(dir.clone(),format!("t{}_c{}.txt",turn,index));
        let saved = keep_whole(cfg,dir.clone(),file.clone(),raw.clone());
        let note = if saved {
            j::put(result,"out_path",file.clone());
            format!("full output saved to {}",file)
        } else if dir == "" { String::from("full output not saved (--no-persist)") } else { String::from("full output not saved") };
        if short { body = bridge_excerpt(shown.clone(),note,8200); }
        else {
            body = format_truncated(shown.clone(),5350,10700,note,if saved { file } else { String::new() });
        }
    } else { body.push_str(shown.clone()); }
    let ok = j::truth(out,"ok");
    let code = j::int(out,"exit_code");
    if !ok && code == -1 && raw.contains("process timeout exceeded") {
        let secs: i64 = if timeout_ms > 0 { (timeout_ms + 999) / 1000 } else { 120 };
        let raise = if secs < most { format!("raise timeout_s (max {}s) or ",most) } else { String::new() };
        body.push_str(format!("\n[timeout {}s · killed; {}run long jobs detached (`nohup CMD </dev/null > LOG 2>&1 & echo $!`) and poll LOG/PID]",secs,raise));
    }
    body.push_str(format!("\n[exit {}]",code));
    result.set("is_error",j::flag(!ok));
    j::put(result,"content",body);
}

fn why_unstarted(cmd: String, cwd: String) -> String {
    if !std::fs::is_dir(cwd.clone()) { return format!("the command could not start: its folder {} does not exist",cwd); }
    if cmd.len() > 200000 { return format!("the command could not start: at {} bytes it is too long for the system. Write long text to a file in parts",cmd.len()); }
    "the command ended without a status"
}

fn run_cancellable_job(cfg: &Json, job: &Json, cancel_file: String) -> String {
    let cmd = j::text(job,"cmd");
    let cwd = j::text(job,"cwd");
    let raw_timeout = j::int(job,"timeout_ms");
    let timeout_ms = if raw_timeout > 0 { raw_timeout } else { 170000 };
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-bash-{}",agy::nonce()));
    if !store::private_folder(dir.clone()) {
        return "[{\"ok\":false,\"exit_code\":-1,\"stdout\":\"\",\"stderr\":\"the command did not run: Gauss could not create its temp folder. The disk may be full\"}]";
    }
    gc::claim(dir.clone());
    let out_path = std::path::join(dir.clone(),"out.bin");
    let done_path = std::path::join(dir.clone(),"done");
    let mut argv: Vec<String> = Vec::new();
    argv.push("-c");
    // No stdin: a sibling started at the same moment can inherit this pipe, and a command reading it would never see the end.
    // On a full disk neither file can be written, so the shell then says on its own pipe what happened.
    argv.push("printf '' >\"$1\" || { echo unopened; exit 1; }; sh -c \"$0\" </dev/null >\"$1\" 2>&1; rc=$?; (printf '%s' \"$rc\" >\"$2.tmp\" && mv -f \"$2.tmp\" \"$2\") || echo unsaved; exit \"$rc\"");
    argv.push(cmd);
    argv.push(out_path.clone());
    argv.push(done_path.clone());
    if stopped(cfg) { let _ = std::fs::remove_dir_all(dir); return "[]"; }
    let h = usap::spawn_pipe(cfg,"/bin/sh",argv,cwd);
    if h <= 0 {
        std::fs::remove_dir_all(dir);
        return "[{\"ok\":false,\"exit_code\":-1,\"stdout\":\"\",\"stderr\":\"failed to spawn bash process\"}]";
    }
    std::process::pipe_close_stdin(h);
    let mut killed = false;
    let mut timed_out = false;
    let own_cancel = j::text(cfg,"call_cancel");
    // In the terminal a gate can wait for a person, on the thread that reads the keys.
    let keys = j::truth(job,"keys") && j::truth(cfg,"tui") && !j::truth(cfg,"bridge_mode");
    let mut unstarted = String::new();
    let mut unsaved = false;
    let mut gone: i64 = 0;
    let started = std::time::monotonic_ns();
    while !std::fs::exists(done_path.clone()) {
        if keys {
            tui_chrome::poll_steering(cfg);
            if tui_chrome::steer_cancelled(cfg) { killed = true; break; }
        }
        if (cancel_file != "" && std::fs::exists(cancel_file.clone())) || (own_cancel != "" && std::fs::exists(own_cancel.clone())) {
            killed = true;
            break;
        }
        if !usap::parent_alive() {
            killed = true;
            break;
        }
        if timeout_ms > 0 && (std::time::monotonic_ns() - started) / 1000000 >= timeout_ms {
            timed_out = true;
            killed = true;
            break;
        }
        // The shell writes the status before it goes, so when it is gone without one there is nothing to wait for.
        // A closed pipe answers at once instead of after the 30 ms.
        let began = std::time::monotonic_ns();
        let word = std::process::pipe_read_line(h,30).unwrap_or("");
        if word == "unsaved" { unsaved = true; break; }
        if word == "unopened" { unstarted = "the command did not run: Gauss could not write in its temp folder. The disk may be full"; break; }
        if std::time::monotonic_ns() - began < 10000000 { gone = gone + 1; } else { gone = 0; }
        if gone >= 3 {
            if !std::fs::exists(done_path.clone()) { unstarted = why_unstarted(j::text(job,"cmd"),j::text(job,"cwd")); }
            break;
        }
    }
    let code = usap::finish_pipe(cfg,h,killed);
    // A command that signals its own process group takes the shell with it: it did run, and the status says how it ended.
    if code > 128 { unstarted = String::new(); }
    let mut stdout = String::new();
    let first = j::int(job,"first_bytes");
    if first > 0 && std::fs::file_size(out_path.clone()) > first {
        let head = std::fs::read_range(out_path.clone(),0,first);
        if head.is_ok() { stdout = sanitize_bytes_lossy(&head.unwrap()); }
    } else if std::fs::is_file(out_path.clone()) {
        let raw_read = std::fs::read_to_string(out_path);
        if raw_read.is_ok() { stdout = sanitize_utf8_lossy(raw_read.unwrap()); }
    }
    std::fs::remove_dir_all(dir);
    let mut stderr = String::new();
    // A line of its own, also behind output that stopped in the middle of one.
    if killed && stdout != "" && !stdout.ends_with("\n") { stderr.push_str("\n"); }
    if timed_out { stderr.push_str("process timeout exceeded"); }
    else if killed { stderr.push_str("cancelled"); }
    else if unsaved { stderr.push_str("\n[Gauss could not write in its temp folder. The disk may be full, and the output above cut]"); }
    else { stderr.push_str(unstarted.clone()); }
    let failed = killed || unstarted != "";
    let entry = j::obj();
    entry.set("ok",j::flag(!failed && code == 0));
    entry.set("exit_code",j::num(if failed { -1 } else { code }));
    j::put(&entry,"stdout",stdout);
    j::put(&entry,"stderr",stderr);
    j::dump(&j::single(entry))
}

// The runtime batch queue cannot be stopped between commands. Give it one command at a time and keep the
// waiting jobs here, so a signal, Escape or a worker cancellation can stop the queue before the next launch.
fn run_batch_file_backed(job: &Json) -> String {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-bash-{}",agy::nonce()));
    if !store::private_folder(dir.clone()) {
        return std::process::run_batch(j::dump(&j::single(j::copy(job))),1);
    }
    gc::claim(dir.clone());
    let out_path = std::path::join(dir.clone(),"out.bin");
    let wrapped = j::copy(job);
    let inner = j::text(job,"cmd");
    // Redirect stdout/stderr to a regular file before exec so unredirected background children
    // never hold run_batch's pipe open (and never get SIGPIPE after unlink).
    j::put(&wrapped,"cmd",format!("exec >{} 2>&1; {}",shell_quote(out_path.clone()),inner));
    let raw = std::process::run_batch(j::dump(&j::single(wrapped)),1);
    let mut captured = String::new();
    if std::fs::is_file(out_path.clone()) {
        let r = std::fs::read_to_string(out_path.clone());
        if r.is_ok() { captured = sanitize_utf8_lossy(r.unwrap()); }
    }
    let _ = std::fs::remove_dir_all(dir);
    let rows = job_results(raw.clone());
    if rows.len() == 0 { return raw; }
    let entry = j::item(&rows,0);
    let existing = j::text(&entry,"stdout");
    if captured != "" {
        j::put(&entry,"stdout",if existing != "" { format!("{}{}",captured,existing) } else { captured });
    }
    j::dump(&j::single(entry))
}

fn run_one(cfg: &Json, job: &Json) -> String {
    if stopped(cfg) { return "[]"; }
    if use_pipes(cfg) { return run_cancellable_job(cfg,job,j::text(cfg,"bridge_cancel")); }
    run_batch_file_backed(job)
}

fn job_worker(inbox: i64) -> i64 {
    let cfg = j::parse_json(std::sync::channel_recv(inbox).unwrap());
    let job = j::parse_json(std::sync::channel_recv(inbox).unwrap());
    let done = std::sync::channel_recv(inbox).unwrap().parse_i64().unwrap_or(-1);
    let index = std::sync::channel_recv(inbox).unwrap();
    std::sync::channel_drop(inbox);
    let result = run_one(&cfg,&job);
    std::sync::channel_send(done,format!("{}:{}",index,result));
    0
}

fn job_results(raw: String) -> Json {
    let mut parsed = std::json::parse(raw.clone());
    if parsed.is_err() { parsed = std::json::parse(sanitize_utf8_lossy(raw)); }
    parsed.unwrap_or(j::arr())
}

fn run_jobs(cfg: &Json, jobs: &Json, limit: i64) -> Json {
    let keys = j::truth(cfg,"tui") && !j::truth(cfg,"bridge_mode");
    if !keys && jobs.len() == 1 { return job_results(run_one(cfg,&j::item(jobs,0))); }
    let done = std::sync::channel_new();
    let info = if use_pipes(cfg) { j::dump(cfg) } else { String::from("{}") };
    let mut threads: Vec<i64> = Vec::new();
    let mut results: Vec<String> = Vec::new();
    let mut live: i64 = 0;
    while true {
        if keys { tui_chrome::poll_steering(cfg); }
        while threads.len() < jobs.len() && live < limit && !stopped(cfg) {
            let inbox = std::sync::channel_new();
            std::sync::channel_send(inbox,info.clone());
            std::sync::channel_send(inbox,j::dump(&j::item(jobs,threads.len())));
            std::sync::channel_send(inbox,format!("{}",done));
            std::sync::channel_send(inbox,format!("{}",threads.len()));
            let thread = std::thread::spawn(job_worker,inbox);
            if thread < 1 { let _ = job_worker(inbox); }
            threads.push(thread);
            results.push("");
            live = live + 1;
        }
        if live == 0 { break; }
        let next = if keys { std::sync::channel_try_recv(done) } else { std::sync::channel_recv(done) };
        if next.is_none() { std::time::sleep_ms(35); continue; }
        let row = next.unwrap();
        let colon = row.find(":") as usize;
        let i = row.slice(0,colon).parse_i64().unwrap() as usize;
        if threads[i] > 0 { std::thread::join(threads[i]); }
        results[i] = row.slice(colon + 1,row.len());
        live = live - 1;
    }
    std::sync::channel_drop(done);
    // Results are consumed in call order even when a later command finished first.
    let out = j::arr();
    for raw in results.iter() {
        let row = job_results(raw.clone());
        if row.len() == 0 { break; }
        out.push(j::item(&row,0));
    }
    out
}

fn shell_quote(raw: String) -> String {
    format!("'{}'",raw.replace("'","'\\''"))
}

// --tool-gate / GAUSS_TOOL_GATE: a program that judges every Bash command before it runs, called as
// `<gate> tool-gate bash <command> <cwd>`. Only exit status 0 lets the command run; a gate that refuses, crashes, is missing or
// never answers stops it, and what the gate printed is what the model reads. It may take as long as a person needs to decide,
// so it has a limit of its own and none of its time counts against the command. "" means the command may run.
fn gate_refusal(cfg: &Json, args: &Json) -> String {
    let gate = j::env("GAUSS_TOOL_GATE");
    if gate == "" { return ""; }
    let cmd = raw_command(args);
    let cwd = j::text(cfg,"cwd");
    let job = j::obj();
    j::put(&job,"cmd",format!("exec {} tool-gate bash {} {}",shell_quote(gate),shell_quote(cmd),shell_quote(cwd.clone())));
    j::put(&job,"cwd",cwd);
    job.set("timeout_ms",j::num(3900000));
    job.set("keys",j::flag(true));
    job.set("first_bytes",j::num(16000));
    let out = j::item(&j::parse_json(run_cancellable_job(cfg,&job,j::text(cfg,"bridge_cancel"))),0);
    if j::truth(&out,"ok") && j::int(&out,"exit_code") == 0 { return ""; }
    let mut why = j::text(&out,"stdout").trim_c().to_string();
    if why == "" { why = j::text(&out,"stderr").trim_c().to_string(); }
    if why == "" { why = "the tool gate gave no answer"; }
    format!("Not run: {}",store::preview(why,4000))
}

// Escape in the terminal ends the turn, so nothing the model asked for starts after it.
fn stopped(cfg: &Json) -> bool {
    if signals::pending() || tui_chrome::steer_cancelled(cfg) || !usap::parent_alive() { return true; }
    let bridge = j::text(cfg,"bridge_cancel");
    let call = j::text(cfg,"call_cancel");
    (bridge != "" && std::fs::exists(bridge)) || (call != "" && std::fs::exists(call))
}

pub fn tool_summary(name: String, args: &Json) -> String {
    if name == "bash" {
        let cmd = raw_command(args);
        return tui::summarize_shell_cmd(cmd,80);
    }
    if name == "todo" {
        let mut op = j::text(args,"op");
        if op == "" { op = j::text(args,"action"); }
        return op;
    }
    if name == "view_image" { return j::text(args,"path"); }
    if name == "usap_subagents" {
        let g = j::text(args,"goal");
        if g != "" { return g; }
        let a = j::text(args,"action");
        if a != "" { return a; }
        let l = j::text(args,"label");
        if l != "" { return l; }
        return j::text(args,"task");
    }
    j::text(args,"action")
}

// What a call does, short enough for the step log.
fn call_did(name: String, args: &Json) -> String {
    store::preview(if name == "bash" && j::text(args,"command") != "" { j::text(args,"command") } else { tool_summary(name,args) },500)
}

fn announce_start(cfg: &Json, call: &Json, args: &Json) {
    if j::truth(cfg,"bridge_mode") { return; }
    let cname = j::text(call,"name");
    agent::log_call(cfg,&j::obj(),j::text(call,"id"),cname.clone(),call_did(cname.clone(),args),"");
    if !j::truth(cfg,"tui") { return; }
    tui_chrome::tool_start(cfg,j::text(call,"id"),cname.clone(),tool_summary(cname,args),args);
}

fn announce_end(cfg: &Json, root: &Json, call: &Json, args: &Json, result: &Json, start: i64) {
    if j::truth(cfg,"bridge_mode") { return; }
    let name = j::text(call,"name");
    if name == "todo" { cfg.set("live_todos",j::field(root,"todos")); }
    let is_err = j::truth(result,"is_error");
    let content = j::text(result,"content");
    if j::truth(cfg,"tui") {
        let err_line = if is_err { tui_chrome::step_failure(content.clone(),120) } else { String::new() };
        tui_chrome::tool_end(cfg,j::text(call,"id"),name.clone(),tool_summary(name.clone(),args),!is_err,std::time::unix_ms() - start,err_line);
    }
    agent::log_call(cfg,root,j::text(call,"id"),name.clone(),"",agy::work_line(name.clone(),call_did(name.clone(),args),content.clone(),is_err));
    ui_transcript::emit_tool_result(cfg,j::text(call,"id"),name,content,is_err);
}

pub fn execute(root: &Json, calls: &Json, msgs: &Json, cfg: &Json, turn: i64) {
    let start = std::time::unix_ms();
    let jobs = j::arr();
    let mut refused: Vec<String> = Vec::new();
    let mut i: usize = 0;
    while i < calls.len() {
        let call = j::item(calls,i);
        let args = j::field(&call,"input");
        announce_start(cfg,&call,&args);
        // Report the latest tool before waiting for the batch (which can take minutes).
        if i + 1 == calls.len() && !j::truth(cfg,"bridge_mode") && j::env("GAUSS_WORKER") == "1" {
            let name = j::text(&call,"name");
            let summary = store::preview(tool_summary(name.clone(),&args),80);
            agent::report_worker_progress(cfg,if summary == "" { name } else { format!("{}: {}",name,summary) },true);
        }
        let is_bash = j::text(&call,"name") == "bash" && raw_command(&args).trim_c() != "";
        let bad = j::text(&j::field(cfg,"bad_calls"),j::text(&call,"id"));
        refused.push(if bad != "" { bad } else if is_bash && !stopped(cfg) { gate_refusal(cfg,&args) } else { String::new() });
        if is_bash && refused[i] == "" {
            let job = j::obj();
            j::put(&job,"cmd",command(cfg,&args));
            j::put(&job,"cwd",j::text(cfg,"cwd"));
            job.set("timeout_ms",j::num(time_limit(&args,j::text(cfg,"provider"))));
            jobs.push(job);
        }
        i = i + 1;
    }
    let halted = stopped(cfg);
    let count = if halted { 0 } else { jobs.len() as i64 };
    let mut results = j::arr();
    if count >= 1 {
        let limit = core::parallel(j::int(cfg,"max-parallel"),count);
        results = run_jobs(cfg,&jobs,limit);
    }
    let mut n: usize = 0;
    i = 0;
    while i < calls.len() {
        let call = j::item(calls,i);
        let args = j::field(&call,"input");
        let name = j::text(&call,"name");
        let result = j::message("tool",j::strval(""));
        j::put(&result,"tool_use_id",j::text(&call,"id"));
        j::put(&result,"name",name.clone());
        result.set("is_error",j::flag(false));
        if refused[i] != "" {
            j::put(&result,"content",refused[i].clone());
            result.set("is_error",j::flag(true));
        } else if halted || ((name != "bash" || n >= results.len()) && stopped(cfg)) {
            j::put(&result,"content","Not run: the user stopped the turn");
            result.set("is_error",j::flag(true));
        } else if name == "bash" && raw_command(&args).trim_c() != "" {
            if n < results.len() {
                let out = j::item(&results,n);
                let job_t = if n < jobs.len() { j::int(&j::item(&jobs,n),"timeout_ms") } else { 0 };
                bash_result(cfg,&result,&out,turn,i,job_t,longest_call(j::text(cfg,"provider")),short_bridge(cfg));
                let cmd_key = raw_command(&args);
                let out_body = j::text(&result,"content");
                let raw_empty = j::text(&out,"stdout").trim_c() == "" && j::text(&out,"stderr").trim_c() == "";
                let loopable = calls.len() == 1 && (!j::truth(&out,"ok") || raw_empty);
                if loopable {
                    let sig = format!("{}\n---\n{}",cmd_key,out_body);
                    if sig == j::text(cfg,"last_bash_sig") {
                        let reps = j::int(cfg,"last_bash_rep") + 1;
                        cfg.set("last_bash_rep",j::num(reps));
                        if reps >= 3 {
                            let warn = format!("\n[loop warning] Repeated the same command {} times with identical output; change approach.",reps);
                            let mut body = j::text(&result,"content");
                            if !short_bridge(cfg) || bridge_bytes(body.clone()) + bridge_bytes(warn.clone()) <= 8704 { body.push_str(warn); }
                            j::put(&result,"content",body);
                        }
                    } else {
                        j::put(cfg,"last_bash_sig",sig);
                        cfg.set("last_bash_rep",j::num(1));
                    }
                } else {
                    j::put(cfg,"last_bash_sig","");
                    cfg.set("last_bash_rep",j::num(0));
                }
                let hint = config::bash_hints_for(cfg, cmd_key);
                if hint != "" {
                    let mut body = j::text(&result,"content");
                    if !short_bridge(cfg) || bridge_bytes(body.clone()) + bridge_bytes(hint.clone()) <= 8704 { body.push_str(hint); }
                    j::put(&result,"content",body);
                }
            } else {
                j::put(&result,"content","bash: process batch failed to return output\n[exit 1]");
                result.set("is_error",j::flag(true));
            }
            n = n + 1;
        } else if name == "todo" { todo(root,&args,&result); }
        else if name == "view_image" {
            let dir = keep_dir(cfg,j::env("GAUSS_WORKER") == "1");
            images::view(cfg,&args,&result,if dir != "" { dir } else { temp_dir(cfg) },format!("t{}_c{}",turn,i));
        }
        else if name == "usap_subagents" { let _ = usap::dispatch(cfg,&args,&result); if !j::truth(cfg,"bridge_mode") { result.remove("atif_ref"); } }
        else if name == "usap_hub" { usap::hub(cfg,&args,&result); if !j::truth(cfg,"bridge_mode") { result.remove("atif_ref"); } }
        else if name == "bash" {
            j::put(&result,"content",r#"bash: command must be a non-empty string; example: {"command":"pwd"}"#);
            result.set("is_error",j::flag(true));
        } else {
            j::put(&result,"content",format!("unknown tool: {}",name));
            result.set("is_error",j::flag(true));
        }
        announce_end(cfg,root,&call,&args,&result,start);
        msgs.push(result);
        i = i + 1;
    }
}

#[test]
fn phase_tasks_and_bulk_ids() {
    let root = j::parse_json(r#"{"todos":[]}"#);
    let init = j::parse_json(r#"{"action":"init","phases":[{"name":"Check","tasks":["one",{"text":"two"}]},{"title":"Ship","items":["three"]}]}"#);
    let result = j::obj();
    todo(&root,&init,&result);
    assert!(!j::truth(&result,"is_error"));
    assert_eq!(tool_summary("todo",&init),"init");
    let tasks = j::field(&root,"todos");
    assert_eq!(tasks.len(),3);
    assert_eq!(j::text(&j::item(&tasks,1),"phase"),"Check");
    let bad = j::obj();
    todo(&root,&j::parse_json(r#"{"action":"done","ids":[1,99]}"#),&bad);
    assert!(j::truth(&bad,"is_error"));
    assert!(j::text(&bad,"content").ends_with("Nothing changed. (received: action, ids)"));
    todo(&root,&j::parse_json(r#"{"action":"init","todos":[{"name":"secret words","state":"x"}],"notes":[]}"#),&bad);
    assert!(j::text(&bad,"content").ends_with("(received: action, todos [name, state], notes (empty))"));
    assert!(!j::text(&bad,"content").contains("secret words"));
    todo(&root,&j::obj(),&bad);
    assert!(j::text(&bad,"content").contains("(received: no fields)"));
    assert_eq!(open_count(&j::field(&root,"todos")),3);
    todo(&root,&j::parse_json(r#"{"action":"done","ids":[1,"2"]}"#),&result);
    assert_eq!(open_count(&j::field(&root,"todos")),1);
    assert_eq!(j::int(&j::parse_json(j::text(&result,"content")),"done"),2);
}

#[test]
fn lifecycle() {
    let root = j::parse_json("{\"todos\":[]}");
    let result = j::obj();
    let add = j::parse_json("{\"op\":\"add\",\"task\":\"test\"}");
    todo(&root,&add,&result);
    let start = j::parse_json("{\"action\":\"start\",\"id\":1}");
    todo(&root,&start,&result);
    let active = j::field(&root,"todos");
    assert_eq!(open_count(&active),1);
    let done = j::parse_json("{\"op\":\"done\",\"id\":1}");
    todo(&root,&done,&result);
    let closed = j::field(&root,"todos");
    assert_eq!(open_count(&closed),0);
    let clear = j::parse_json("{\"op\":\"clear\"}");
    todo(&root,&clear,&result);
    assert_eq!(j::text(&result,"content"),"[]");

    // UltraPlan parity: init with list, prefix match, block+reason, auto-promote, unblock, bulk done, append
    let init_op = j::parse_json("{\"op\":\"init\",\"list\":[{\"phase\":\"Inspect\",\"items\":[\"read code\",\"review tests\"]},{\"phase\":\"Build\",\"items\":[\"ship\"]}]}");
    todo(&root,&init_op,&result);
    let t0 = j::field(&root,"todos");
    assert_eq!(t0.len(),3);
    assert_eq!(j::text(&j::item(&t0,0),"status"),"in_progress");

    let blk = j::parse_json("{\"op\":\"block\",\"task\":\"read\",\"reason\":\"waiting on spec\"}");
    todo(&root,&blk,&result);
    let t1 = j::field(&root,"todos");
    assert_eq!(j::text(&j::item(&t1,0),"status"),"blocked");
    assert_eq!(j::text(&j::item(&t1,0),"reason"),"waiting on spec");
    assert_eq!(j::text(&j::item(&t1,1),"status"),"in_progress");

    let unblk = j::parse_json("{\"op\":\"unblock\",\"task\":\"read code\"}");
    todo(&root,&unblk,&result);
    let t2 = j::field(&root,"todos");
    assert_eq!(j::text(&j::item(&t2,0),"status"),"pending");

    // Idempotent init preserves recorded progress
    todo(&root,&init_op,&result);
    let t_idem = j::field(&root,"todos");
    assert_eq!(j::text(&j::item(&t_idem,1),"status"),"in_progress");

    // Empty init fails closed without erasing existing todos
    let bad_init = j::parse_json("{\"op\":\"init\",\"list\":[]}");
    let err_res = j::obj();
    todo(&root,&bad_init,&err_res);
    assert!(j::truth(&err_res,"is_error"));
    assert_eq!(j::field(&root,"todos").len(),3);

    // Starting an already-done task must not demote the current active task
    let d0 = j::parse_json("{\"op\":\"done\",\"task\":\"read code\"}");
    todo(&root,&d0,&result);
    let s0 = j::parse_json("{\"op\":\"start\",\"task\":\"read code\"}");
    todo(&root,&s0,&result);
    let t_after = j::field(&root,"todos");
    assert_eq!(j::text(&j::item(&t_after,0),"status"),"done");
    assert_eq!(j::text(&j::item(&t_after,1),"status"),"in_progress");

    let bulk_done = j::parse_json("{\"op\":\"done\",\"items\":[\"read code\",\"review tests\",\"ship\"]}");
    todo(&root,&bulk_done,&result);
    let t3 = j::field(&root,"todos");
    assert_eq!(open_count(&t3),0);
}

#[test]
fn bash_detaches_tty_truncates_head_tail_and_reports_timeout() {
    let args = j::parse_json("{\"command\":\"test ! -t 0 && echo NOT_TTY\"}");
    assert_eq!(time_limit(&j::parse_json(r#"{"timeout_s":420}"#),"claude-code"),420000);
    let wrapped = command(&j::obj(),&args);
    assert!(wrapped.ends_with(" </dev/null"));

    let mut big = String::from("HEAD_START\n");
    let mut k: i64 = 0;
    while k < 400 {
        big.push_str("cargo:rerun-if-changed=../resources/some/file/path/index.txt\n");
        k = k + 1;
    }
    big.push_str("error: could not compile crate due to 2 previous errors\nTAIL_END\n");
    let out = j::obj();
    j::put(&out, "stdout", big);
    j::put(&out, "stderr", "");
    out.set("exit_code", j::num(101));
    out.set("ok", j::flag(false));
    let res = j::obj();
    bash_result(&j::obj(), &res, &out, 1, 0, 120000, 600, false);
    let content = j::text(&res, "content");
    assert!(content.contains("full output not saved (--no-persist)"));
    assert!(content.contains("HEAD_START"));
    assert!(content.contains("bytes omitted"));
    assert!(content.contains("error: could not compile crate"));
    assert!(content.contains("TAIL_END"));
    assert!(content.contains("[exit 101]"));

    let tout = j::obj();
    j::put(&tout, "stdout", "partial line");
    j::put(&tout, "stderr", "\nprocess timeout exceeded");
    tout.set("exit_code", j::num(-1));
    tout.set("ok", j::flag(false));
    let tres = j::obj();
    bash_result(&j::obj(), &tres, &tout, 2, 0, 120000, 600, false);
    let tc = j::text(&tres, "content");
    assert!(tc.contains("(max 600s)"));
    assert!(tc.contains("process timeout exceeded"));
    assert!(tc.contains("[timeout 120s · killed;"));
    assert!(tc.contains("nohup CMD </dev/null"));
    bash_result(&j::obj(), &tres, &tout, 2, 0, 170000, 170, false);
    assert!(!j::text(&tres,"content").contains("raise timeout_s"));
}

#[test]
fn a_worker_keeps_large_output_in_its_own_folder() {
    let home = std::path::join(std::env::temp_dir(),format!("gauss-keep-test-{}",std::time::monotonic_ns()));
    let cfg = j::obj();
    j::put(&cfg,"run-dir",home.clone());
    let raw = format!("start\n{}middle line\n{}end\n","x".repeat(20000),"y".repeat(20000));
    let out = j::parse_json(r#"{"ok":true,"exit_code":0,"stderr":""}"#);
    j::put(&out,"stdout",raw.clone());
    // Not through the variable: every test of this process would be a worker meanwhile.
    let res = j::obj();
    bash_result_of(&cfg,true,&res,&out,3,1,120000,600,false);
    let file = j::text(&res,"out_path");
    assert_eq!(file,std::path::join(home.clone(),"out/t3_c1.txt"));
    assert!(j::text(&res,"content").contains(format!("full output saved to {}",file)));
    assert_eq!(std::fs::read_to_string(file.clone()).unwrap(),raw);

    let _ = std::fs::remove_dir_all(home);
}

#[test]
fn a_stopped_command_says_so_on_its_own_line() {
    let cfg = j::obj();
    let job = j::parse_json(r#"{"cmd":"printf half; sleep 20","cwd":"/","timeout_ms":600}"#);
    let row = j::item(&j::parse_json(run_cancellable_job(&cfg,&job,"")),0);
    assert_eq!(j::text(&row,"stdout"),"half");
    assert_eq!(j::text(&row,"stderr"),"\nprocess timeout exceeded");
    let mark = std::path::join(std::env::temp_dir(),format!("gauss-stop-test-{}",std::time::monotonic_ns()));
    j::put(&job,"cmd",format!("printf half; touch '{}'; sleep 20",mark));
    job.set("timeout_ms",j::num(10000));
    let gone = j::item(&j::parse_json(run_cancellable_job(&cfg,&job,mark.clone())),0);
    assert_eq!(j::text(&gone,"stderr"),"\ncancelled");
    let res = j::obj();
    bash_result(&cfg,&res,&gone,1,0,10000,600,false);
    assert_eq!(tui_chrome::step_failure(j::text(&res,"content"),120),"cancelled");
    let _ = std::fs::remove_file(mark);
}

#[test]
fn tool_gate_stops_refused_commands_and_keeps_results_in_order() {
    let dir = std::path::join(std::env::temp_dir(),format!("gauss-gate-test-{}",std::time::monotonic_ns()));
    assert!(std::fs::create_dir_all(dir.clone()).is_ok());
    let gate = std::path::join(dir.clone(),"gate");
    let script = "#!/bin/sh\n[ \"$1 $2\" = \"tool-gate bash\" ] || exit 9\ncase \"$3\" in *forbidden*) echo \"the gate said no\"; exit 3;; esac\nexit 0\n";
    assert!(std::fs::write_atomic(gate.clone(),script).is_ok());
    let mut chmod: Vec<String> = Vec::new();
    chmod.push("755");
    chmod.push(gate.clone());
    let _ = std::process::run_timeout("/bin/chmod",chmod,"/",5000);
    let cfg = j::obj();
    j::put(&cfg,"cwd",dir.clone());
    cfg.set("max-parallel",j::num(2));
    let root = j::parse_json("{\"todos\":[]}");
    let calls = j::parse_json("[{\"id\":\"a\",\"name\":\"bash\",\"input\":{\"command\":\"echo 'it is' one\"}},{\"id\":\"b\",\"name\":\"bash\",\"input\":{\"command\":\"touch forbidden\"}},{\"id\":\"c\",\"name\":\"bash\",\"input\":{\"cmd\":\"echo three\"}}]");
    std::env::set_var("GAUSS_TOOL_GATE",gate);
    let msgs = j::arr();
    execute(&root,&calls,&msgs,&cfg,1);
    // A gate that is not there refuses everything.
    std::env::set_var("GAUSS_TOOL_GATE",std::path::join(dir.clone(),"missing"));
    let none = j::arr();
    execute(&root,&calls,&none,&cfg,2);
    std::env::set_var("GAUSS_TOOL_GATE","");
    assert_eq!(msgs.len(),3);
    assert!(j::text(&j::item(&msgs,0),"content").contains("it is one"));
    assert_eq!(j::text(&j::item(&msgs,1),"content"),"Not run: the gate said no");
    assert!(j::truth(&j::item(&msgs,1),"is_error"));
    assert!(j::text(&j::item(&msgs,2),"content").contains("three"));
    assert!(!std::fs::exists(std::path::join(dir.clone(),"forbidden")));
    assert_eq!(none.len(),3);
    assert!(j::text(&j::item(&none,0),"content").starts_with("Not run: "));
    assert!(j::truth(&j::item(&none,2),"is_error"));
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn binary_non_utf8_bash_output_never_crashes() {
    assert_eq!(sanitize_utf8_lossy("hello 🚀 日本語"), "hello 🚀 日本語");
    let cfg = j::obj();
    j::put(&cfg, "cwd", "/tmp");
    cfg.set("max-parallel", j::num(1));
    let root = j::parse_json("{\"todos\":[]}");
    let calls = j::parse_json("[{\"id\":\"c1\",\"name\":\"bash\",\"input\":{\"command\":\"printf '\\\\317\\\\372\\\\355\\\\376\\\\000ok-after-bin\\\\n'\"}}]");
    let msgs = j::arr();
    execute(&root, &calls, &msgs, &cfg, 1);
    assert_eq!(msgs.len(), 1);
    let m = j::item(&msgs, 0);
    let txt = j::text(&m, "content");
    assert!(!j::truth(&m, "is_error"));
    assert!(txt.contains("ok-after-bin"));
    assert!(txt.contains("�"));
    assert!(txt.contains("[exit 0]"));
}

#[test]
fn bash_hints_append_to_matching_tool_results() {
    let prev = j::env("GAUSS_CONFIG_DIR");
    let dir = std::path::join(std::env::temp_dir(), format!("gauss-tool-hints-{}", std::time::unix_ms()));
    std::fs::create_dir_all(dir.clone()).unwrap();
    let body = "{\"bashHints\":[{\"match\":\"echo trigger\",\"hint\":\"Try the faster tool.\"}]}";
    std::fs::write_atomic(std::path::join(dir.clone(), "config.json"), body.to_string()).unwrap();
    std::env::set_var("GAUSS_CONFIG_DIR", dir.clone());
    let cfg = j::obj();
    j::put(&cfg, "cwd", "/tmp");
    cfg.set("max-parallel", j::num(1));
    let root = j::parse_json("{\"todos\":[]}");
    let calls = j::parse_json("[{\"id\":\"h1\",\"name\":\"bash\",\"input\":{\"command\":\"echo trigger\"}},{\"id\":\"h2\",\"name\":\"bash\",\"input\":{\"command\":\"echo plain\"}}]");
    let msgs = j::arr();
    execute(&root, &calls, &msgs, &cfg, 1);
    std::env::set_var("GAUSS_CONFIG_DIR", prev);
    let _ = std::fs::remove_dir_all(dir);
    assert_eq!(msgs.len(), 2);
    assert!(j::text(&j::item(&msgs, 0), "content").ends_with("[exit 0]\n[hint] Try the faster tool."));
    assert!(j::text(&j::item(&msgs, 1), "content").ends_with("[exit 0]"));
}
