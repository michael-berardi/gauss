// Keep limits small enough for both the model and the host.
#[total]
pub fn turns(n: i64) -> i64
    ensures { result >= 1 && result <= 1000 }
{
    if n < 1 { 1 } else if n > 1000 { 1000 } else { n }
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

#[total]
pub fn deadline(ms: i64) -> i64
    ensures { result >= 1 && result <= 170000 }
{
    if ms < 1 { 120000 } else if ms > 170000 { 170000 } else { ms }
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
pub fn budget(context: i64, reserve: i64) -> i64
    requires { context >= 8192 && context <= 2000000 && reserve >= 1 && reserve <= 4096 }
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

#[test]
fn bounds() {
    assert_eq!(turns(0), 1);
    assert_eq!(parallel(100, 4), 4);
    assert_eq!(parallel(50, 60), 32);
    assert_eq!(deadline(0), 120000);
    assert_eq!(deadline(200000), 170000);
    assert_eq!(tokens(5), 2);
    assert_eq!(window(1), 8192);
    assert_eq!(budget(8192, 4096), 4096);
    assert_eq!(transition(2, 1), 2);
    assert_eq!(can_finish(1, 1), 0);
    assert_eq!(can_finish(0, 1), 1);
    assert_eq!(can_finish(1, 0), 1);
}
