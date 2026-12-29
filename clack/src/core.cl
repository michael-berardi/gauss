// Keep limits small enough for both the model and the host.
#[total]
pub fn turns(n: i64) -> i64
    ensures { result >= 1 && result <= 1000 }
{
    if n < 1 { 1 } else if n > 1000 { 1000 } else { n }
}

// An explicit zero is the unlimited sentinel, not a budget to clamp to one.
pub fn turn_cap(n: i64) -> i64
{
    if n == 0 { return 0; }
    turns(n)
}

#[total]
pub fn parallel(n: i64, jobs: i64) -> i64
    requires { jobs >= 1 }
    ensures { result >= 1 && result <= 32 && result <= jobs }
{
    if jobs > 32 {
        if n < 1 { 1 } else if n > 32 { 32 } else { n }
    } else {
        if n < 1 { 1 } else if n > jobs { jobs } else { n }
    }
}

// The longest a tool call may take, in seconds. agy drops a call after 180 s, whatever it is told; the others wait.
#[total]
pub fn longest(short: bool) -> i64
    ensures { result == 170 || result == 600 }
{
    if short { 170 } else { 600 }
}

#[total]
pub fn deadline(ms: i64, short: bool) -> i64
    ensures { result >= 1 && result <= 600000 }
{
    if ms < 1 { 120000 }
    else if short { if ms > 170000 { 170000 } else { ms } }
    else if ms > 600000 { 600000 } else { ms }
}

#[total]
pub fn tokens(chars: i64) -> i64
    requires { chars >= 0 && chars <= 1000000000000 }
    ensures { result >= 0 && result <= 250000000000 }
{
    (chars + 3) / 4
}

#[total]
pub fn window(n: i64) -> i64
    ensures { result >= 8192 && result <= 2000000 }
{
    if n < 8192 { 8192 } else if n > 2000000 { 2000000 } else { n }
}

#[total]
pub fn reply_reserve(context: i64, max_output: i64) -> i64
    requires { context >= 8192 && context <= 2000000 }
    ensures { result >= 4096 && result <= 1000000 }
{
    let cap = context / 2;
    let clamped = if max_output <= 0 { 0 } else if max_output > 995904 { 995904 } else { max_output };
    let want = clamped + 4096;
    if want > cap { cap } else { want }
}

#[total]
pub fn budget(context: i64, reserve: i64) -> i64
    requires { context >= 8192 && context <= 2000000 && reserve >= 1 && reserve <= 1000000 && reserve <= context - 4096 }
    ensures { result >= 4096 && result < context && result + reserve == context }
{
    context - reserve
}

// 0 pending, 1 in progress, 2 done. A completed task cannot regress.
#[total]
pub fn transition(state: i64, target: i64) -> i64
    requires { state >= 0 && state <= 2 && target >= 0 && target <= 2 }
    ensures { result >= state && result >= target && result <= 2 }
{
    if target > state { target } else { state }
}

#[total]
pub fn can_finish(open_todos: i64, remaining_turns: i64) -> i64
    requires { open_todos >= 0 && remaining_turns >= 0 && open_todos <= 1000000000 && remaining_turns <= 1000 }
    ensures { result >= 0 && result <= 1 && result + open_todos >= 1 && result + remaining_turns >= 1 && (result == 0 || open_todos == 0 || remaining_turns == 0) }
{
    if open_todos > 0 { if remaining_turns > 0 { 0 } else { 1 } } else { 1 }
}

// USAP DAG wave bound: any acyclic schedule over N tasks has wave depth in [0, N-1].
#[total]
pub fn usap_wave_bound(wave: i64, task_count: i64) -> i64
    requires { task_count >= 1 && task_count <= 32 && wave >= 0 }
    ensures { result >= 0 && result < task_count }
{
    if wave >= task_count { task_count - 1 } else { wave }
}

// Total concurrent USAP subagents across all usage providers: at least 64
// (8 providers x 8 workers, or 3 providers x 8 = 24+) and at least per_provider * 4.
#[total]
pub fn usap_total_workers(per_provider: i64) -> i64
    ensures { result >= 64 && result <= 128 }
{
    let p = if per_provider < 1 { 1 } else if per_provider > 32 { 32 } else { per_provider };
    let scaled = p * 4;
    if scaled > 64 { if scaled > 128 { 128 } else { scaled } } else { 64 }
}

// USAP batch size invariant: 1..=32 workers per run.
#[total]
pub fn usap_batch_valid(n: i64) -> i64
    ensures { result >= 0 && result <= 1 }
{
    if n >= 1 && n <= 32 { 1 } else { 0 }
}

// Bounded UltraPlan todo status code: 0=pending, 1=in_progress, 2=done, 3=blocked, 4=dropped.
#[total]
pub fn todo_status_bound(code: i64) -> i64
    ensures { result >= 0 && result <= 4 }
{
    if code < 0 { 0 } else if code > 4 { 4 } else { code }
}

#[test]
fn bounds() {
    assert_eq!(turns(0), 1);
    assert_eq!(turn_cap(0), 0);
    assert_eq!(turn_cap(-1), 1);
    assert_eq!(turn_cap(400), 400);
    assert_eq!(turn_cap(1001), 1000);
    assert_eq!(parallel(100, 4), 4);
    assert_eq!(parallel(50, 60), 32);
    assert_eq!(usap_total_workers(1), 64);
    assert_eq!(usap_total_workers(8), 64);
    assert_eq!(usap_total_workers(20), 80);
    assert_eq!(usap_total_workers(32), 128);
    assert_eq!(longest(true), 170);
    assert_eq!(longest(false), 600);
    assert_eq!(deadline(0, true), 120000);
    assert_eq!(deadline(200000, true), 170000);
    assert_eq!(deadline(200000, false), 200000);
    assert_eq!(deadline(9000000, false), 600000);
    assert_eq!(tokens(5), 2);
    assert_eq!(window(1), 8192);
    assert_eq!(budget(8192, 4096), 4096);
    assert_eq!(transition(2, 1), 2);
    assert_eq!(can_finish(1, 1), 0);
    assert_eq!(can_finish(0, 1), 1);
    assert_eq!(can_finish(1, 0), 1);
}
