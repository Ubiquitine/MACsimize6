// Run with: node --test --test-isolation=none tests/desktop-removal.test.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(`${__dirname}/../contents/code/main.js`, "utf8");

function signal()
{
    const handlers = [];
    return {
        connect(fn) { handlers.push(fn); },
        emit(...args) { handlers.forEach(fn => fn(...args)); }
    };
}

function setup(animationTime = 700, asyncFullscreen = false, config = {})
{
    const timers = [], windows = [], deleted = new Set(), panelCalls = [];
    let nextId = 0;
    let currentDesktop;
    const workspace = {
        desktops: [], screens: [{}], windowAdded: signal(), windowActivated: signal(),
        desktopsChanged: signal(), currentDesktopChanged: signal(),
        currentActivity: config.activity ?? "", currentActivityChanged: signal(),
        setActivity(activity) {
            this.currentActivity = activity;
            this.currentActivityChanged.emit(activity);
        },
        get currentDesktop() { return currentDesktop; },
        set currentDesktop(desktop) {
            assert.ok(this.desktops.includes(desktop), "Invalid current desktop");
            if (desktop === currentDesktop) return;
            const previous = currentDesktop;
            currentDesktop = desktop;
            this.currentDesktopChanged.emit(previous);
        },
        windowList() { return windows; },
        clientArea() { return { width: 1920, height: 1080 }; },
        raiseWindow() {},
        createDesktop(index, name) {
            if (this.desktops.length >= (config.desktopLimit ?? Infinity)) return;
            const desktop = new Proxy({
                id: `desktop-${++nextId}`, name,
                get x11DesktopNumber() { return workspace.desktops.indexOf(desktop) + 1; }
            }, {
                get(target, key) {
                    assert.ok(!deleted.has(desktop), "Read from a deleted desktop");
                    return target[key];
                },
                set(target, key, value) {
                    assert.ok(!deleted.has(desktop), "Write to a deleted desktop");
                    target[key] = value;
                    return true;
                }
            });
            this.desktops.splice(index, 0, desktop);
            this.desktopsChanged.emit();
        },
        removeDesktop(desktop) {
            const index = this.desktops.indexOf(desktop);
            assert.ok(index >= 0, "Removing an already deleted desktop");
            if (this.desktops.length === 1) return;
            this.desktops.splice(index, 1);
            const fallback = this.desktops[Math.min(index, this.desktops.length - 1)];
            if (this.currentDesktop === desktop) this.currentDesktop = fallback;
            for (const window of windows) {
                if (window.desktops.includes(desktop)) window.desktops = [fallback];
            }
            // KWin emits the list change before destroying the removed QObject.
            this.desktopsChanged.emit();
            deleted.add(desktop);
        },
        setDesktopCount(count) {
            assert.ok(count >= 1 && count < this.desktops.length);
            // KWin truncates the full list before emitting individual removals.
            const removed = this.desktops.splice(count);
            if (removed.includes(this.currentDesktop)) this.currentDesktop = this.desktops.at(-1);
            for (const desktop of removed) {
                for (const window of windows) {
                    if (window.desktops.includes(desktop)) {
                        const index = Math.min(this.desktops.length - 1, count + removed.indexOf(desktop));
                        window.desktops = [this.desktops[index]];
                    }
                }
                this.desktopsChanged.emit();
                deleted.add(desktop);
            }
        }
    };
    workspace.createDesktop(0, "User desktop");
    workspace.currentDesktop = workspace.desktops[0];
    const options = { configChanged: signal() };
    const context = vm.createContext({
        workspace, options, KWin: { MaximizeArea: 0 }, print() {},
        callDBus(...args) { panelCalls.push(args); },
        readConfig(key, fallback) {
            return key === "smoothAnimationTime" ? animationTime : (config[key] ?? fallback);
        },
        QTimer: class {
            constructor() { this.timeout = signal(); }
            start() { timers.push(() => this.timeout.emit()); }
        }
    });
    // Desktops and windows that exist before the script starts.
    if (config.before) config.before(workspace, addWindow);
    vm.runInContext(source, context);
    function addWindow(id, skipTaskbar = false, resourceClass = id, maximized = false)
    {
        let desktops = [workspace.currentDesktop], closed = false;
        let maximizedMode = maximized ? 3 : 0, fullScreen = false;
        const window = {
            internalId: id, caption: id, resourceClass, normalWindow: true,
            maximizable: true, fullScreenable: true, width: 800, height: 600,
            minimized: false, skipTaskbar,
            activities: workspace.currentActivity ? [workspace.currentActivity] : [],
            activitiesChanged: signal(),
            setActivities(...activities) {
                this.activities = activities;
                this.activitiesChanged.emit();
            },
            get maximizeMode() { return maximizedMode; },
            setMaximize(vertically, horizontally) {
                const mode = (vertically ? 1 : 0) | (horizontally ? 2 : 0);
                if (mode === maximizedMode) return;
                this.maximizedAboutToChange.emit(mode);
                maximizedMode = mode;
            },
            get fullScreen() { return fullScreen; },
            set fullScreen(value) {
                const apply = () => {
                    if (fullScreen === value) return;
                    fullScreen = value;
                    this.fullScreenChanged.emit();
                };
                if (asyncFullscreen) timers.push(apply);
                else apply();
            },
            maximizedAboutToChange: signal(), minimizedChanged: signal(),
            interactiveMoveResizeStarted: signal(), interactiveMoveResizeFinished: signal(), move: false,
            fullScreenChanged: signal(), captionChanged: signal(), closed: signal(),
            get desktops() { return desktops; },
            set desktops(value) {
                assert.ok(!closed, "Moving a closed window");
                assert.ok(value.every(desktop => workspace.desktops.includes(desktop)), "Invalid destination desktop");
                desktops = Array.from(value);
            },
            get onAllDesktops() { return desktops.length === 0; },
            set onAllDesktops(value) {
                assert.ok(!closed, "Changing a closed window");
                if (value) desktops = [];
                else if (desktops.length === 0) desktops = [workspace.currentDesktop];
            },
            close() {
                this.closed.emit();
                windows.splice(windows.indexOf(this), 1);
                closed = true;
            }
        };
        windows.push(window);
        workspace.windowAdded.emit(window);
        return window;
    }
    return {
        workspace, addWindow, panelCalls,
        // What the settings dialog does: new values, then KWin reads its
        // configuration again.
        reconfigure(changes = {}) { Object.assign(config, changes); options.configChanged.emit(); },
        get locked() { return vm.runInContext("Boolean(panelVisibilityLock)", context); },
        get pendingTimers() { return vm.runInContext("pendingTimers.size", context); },
        step() { assert.ok(timers.length); timers.shift()(); },
        flush() { while (timers.length) timers.shift()(); }
    };
}

// Two activities, "A" and "B", each with a regular window on the first
// desktop. Windows are maximized from there, in the current activity.
function setupRows(config = {})
{
    const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A", ...config });
    const ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regularA");
    ws.setActivity("B");
    h.addWindow("regularB");
    ws.setActivity("A");
    return {
        h, ws, home,
        pos: w => ws.desktops.indexOf(w.desktops[0]) + 1,
        names: () => ws.desktops.slice(1).map(d => d.name),
        maximize(id, resourceClass = id)
        {
            ws.currentDesktop = home;
            const w = h.addWindow(id, false, resourceClass);
            w.setMaximize(true, true);
            h.flush();
            return w;
        }
    };
}

test("a maximized window takes a desktop that a window of another activity has", () => {
    const { h, ws, home, maximize } = setupRows();
    const a = maximize("a");
    ws.setActivity("B");
    const b = maximize("b");
    assert.equal(ws.desktops.length, 2, "No new desktop is created");
    assert.deepEqual(b.desktops, a.desktops);
    assert.equal(ws.currentDesktop, b.desktops[0]);
    const intruder = h.addWindow("intruder");
    h.flush();
    assert.deepEqual(intruder.desktops, [home], "The desktop is exclusive in this activity, too");
});

for (const exclusive of [true, false])
{
    test(`a regular window does not stay on a desktop that is dedicated in another activity: exclusiveDesktops=${exclusive}`, () => {
        const { h, ws, home, maximize } = setupRows({ exclusiveDesktops: exclusive });
        const a = maximize("a");
        ws.setActivity("B");
        assert.equal(ws.currentDesktop, a.desktops[0], "The desktop looks empty in this activity");
        const w = h.addWindow("w");
        h.flush();
        assert.deepEqual(w.desktops, exclusive ? [home] : a.desktops);
        assert.equal(ws.currentDesktop, w.desktops[0]);
    });
}

test("a window that opens maximized on a desktop of another activity takes it", () => {
    const { h, ws, maximize } = setupRows();
    const a = maximize("a");
    ws.setActivity("B");
    const b = h.addWindow("b", false, "b", true);
    assert.deepEqual(b.desktops, a.desktops, "It stays without being moved");
    h.flush();
    assert.deepEqual(b.desktops, a.desktops);
    assert.equal(ws.desktops.length, 2);
    assert.equal(ws.currentDesktop, a.desktops[0]);
});

test("a maximized window takes the first free desktop of its row", () => {
    const { h, ws, pos, maximize } = setupRows();
    maximize("a1");
    maximize("a2");
    ws.setActivity("B");
    ws.currentDesktop = ws.desktops[2];
    const b = h.addWindow("b", false, "b", true);
    h.flush();
    assert.equal(pos(b), 2, "Not the desktop it opened on, which would leave a gap before it");
    assert.equal(ws.currentDesktop, ws.desktops[1]);
    assert.equal(ws.desktops.length, 3);
});

test("a new dedicated desktop does not leave a gap in another activity", () => {
    const { ws, pos, names, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    assert.deepEqual([pos(a2), pos(a1)], [2, 3], "The new window is next to the current desktop");
    ws.setActivity("B");
    const b1 = maximize("b1"), b2 = maximize("b2");
    assert.equal(ws.desktops.length, 3, "Both activities use the same two desktops");
    assert.deepEqual([pos(b2), pos(b1)], [2, 3]);
    const before = [b1.desktops[0], b2.desktops[0]];
    ws.setActivity("A");
    const a3 = maximize("a3");
    assert.deepEqual([pos(a3), pos(a2), pos(a1)], [2, 3, 4]);
    assert.deepEqual(names(), ["a3", "a2", "a1"]);
    assert.deepEqual([b1.desktops[0], b2.desktops[0]], before, "The windows of the other activity stay where they are");
    assert.deepEqual([pos(b2), pos(b1)], [2, 3], "and keep their positions");
    assert.equal(ws.desktops.length, 4);
    ws.setActivity("B");
    assert.deepEqual(names().slice(0, 2), ["b2", "b1"]);
});

for (const action of ["restore", "close", "minimize"])
{
    test(`giving up a desktop that another activity keeps closes the gap: ${action}`, () => {
        const { h, ws, home, pos, names, maximize } = setupRows();
        const a1 = maximize("a1"), a2 = maximize("a2");
        ws.setActivity("B");
        const b1 = maximize("b1"), b2 = maximize("b2");
        const before = [b1.desktops[0], b2.desktops[0]];
        ws.setActivity("A");
        const a3 = maximize("a3");
        assert.equal(ws.desktops.length, 4);
        if (action === "restore") a3.setMaximize(false, false);
        else if (action === "close") a3.close();
        else { a3.minimized = true; a3.minimizedChanged.emit(); }
        h.flush();
        assert.equal(ws.currentDesktop, home);
        assert.deepEqual([pos(a2), pos(a1)], [2, 3], "The windows that followed move back");
        assert.equal(ws.desktops.length, 3, "The last desktop is not needed anymore");
        assert.deepEqual([b1.desktops[0], b2.desktops[0]], before);
        assert.deepEqual(names(), ["a2", "a1"]);
        if (action !== "close") assert.deepEqual(a3.desktops, [home]);
    });
}

for (const action of ["restore", "close", "minimize"])
{
    test(`a shared desktop stays as long as one of its windows is left: ${action}`, () => {
        const { h, ws, home, maximize } = setupRows();
        const a = maximize("a");
        const shared = a.desktops[0];
        ws.setActivity("B");
        const b = maximize("b");
        if (action === "restore") b.setMaximize(false, false);
        else if (action === "close") b.close();
        else { b.minimized = true; b.minimizedChanged.emit(); }
        h.flush();
        assert.deepEqual(ws.desktops, [home, shared]);
        assert.deepEqual(a.desktops, [shared]);
        assert.equal(a.maximizeMode, 3);
        assert.equal(shared.name, "a", "It is named after the window that is left");
        assert.equal(ws.currentDesktop, home);
        if (action !== "close") assert.deepEqual(b.desktops, [home], "A regular desktop, not one of the other activity");
        ws.setActivity("A");
        ws.currentDesktop = shared;
        a.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home], "The last window removes it");
    });
}

test("a shared desktop is named after the window of the current activity", () => {
    const { ws, maximize } = setupRows();
    const a = maximize("a");
    const shared = a.desktops[0];
    ws.setActivity("B");
    assert.equal(shared.name, "a", "A desktop of one activity keeps its name in the others");
    const b = maximize("b");
    assert.equal(shared.name, "b");
    a.caption = "a2";
    a.captionChanged.emit();
    assert.equal(shared.name, "b", "A window of another activity does not rename it");
    ws.setActivity("A");
    assert.equal(shared.name, "a2");
    b.caption = "b2";
    b.captionChanged.emit();
    assert.equal(shared.name, "a2");
    ws.setActivity("B");
    assert.equal(shared.name, "b2");
});

for (const reason of ["second window of its app", "regular window moved there by hand"])
{
    test(`nothing is inserted if a window that follows cannot move on: ${reason}`, () => {
        const { h, ws, home, pos, maximize } = setupRows();
        const a1 = maximize("a1");
        const d2 = a1.desktops[0];
        ws.setActivity("B");
        const b1 = maximize("b1");
        ws.setActivity("A");
        if (reason === "second window of its app")
        {
            ws.currentDesktop = d2;
            assert.deepEqual(h.addWindow("companion", false, "a1").desktops, [d2]);
        }
        else
        {
            ws.windowList().find(w => w.internalId === "regularA").desktops = [d2];
        }
        const a2 = maximize("a2");
        assert.deepEqual(ws.desktops.slice(0, 2), [home, d2], "Nothing was put before it");
        assert.equal(pos(a2), 3, "The new window goes to the end of the row");
        assert.deepEqual([pos(a1), pos(b1)], [2, 2]);
        assert.equal(ws.desktops.length, 3);
    });
}

test("a free desktop after a window that cannot move on is taken without a new desktop", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    maximize("a1");
    maximize("a2");
    ws.setActivity("B");
    ws.windowList().find(w => w.internalId === "regularB").desktops = [ws.desktops[1]];
    ws.currentDesktop = home;
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    assert.equal(ws.desktops.length, 3, "No desktop is created on the way");
    h.flush();
    assert.equal(pos(b), 3);
});

test("the view follows a window that moves back", () => {
    const { h, ws, pos, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("B");
    maximize("b1");
    maximize("b2");
    ws.setActivity("A");
    ws.currentDesktop = a1.desktops[0];
    a2.close();
    h.flush();
    assert.equal(pos(a1), 2);
    assert.equal(ws.currentDesktop, a1.desktops[0]);
});

test("a desktop is inserted as usual if nothing of another activity follows", () => {
    const { pos, maximize } = setupRows();
    const a1 = maximize("a1");
    const desktop = a1.desktops[0];
    const a2 = maximize("a2");
    assert.deepEqual(a1.desktops, [desktop], "The window that follows keeps its desktop");
    assert.deepEqual([pos(a2), pos(a1)], [2, 3]);
});

test("an empty desktop of the user is neither taken nor moved", () => {
    const { ws, home, pos, maximize } = setupRows();
    const a1 = maximize("a1");
    ws.setActivity("B");
    maximize("b1");
    ws.setActivity("A");
    ws.createDesktop(2, "Mine");
    const mine = ws.desktops[2];
    const a2 = maximize("a2");
    assert.deepEqual(ws.desktops.slice(0, 3), [home, a1.desktops[0], mine]);
    assert.equal(pos(a2), 4);
    assert.equal(mine.name, "Mine");
});

test("a regular desktop with regular windows of another activity stays a regular one", () => {
    const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A" }), ws = h.workspace, home = ws.currentDesktop;
    ws.createDesktop(1, "Mine");
    const mine = ws.desktops[1];
    ws.currentDesktop = mine;
    const other = h.addWindow("other");
    ws.setActivity("B");
    const b = h.addWindow("b", false, "b", true);
    h.flush();
    assert.deepEqual(ws.desktops.map(d => d.name), ["User desktop", "Mine", "b"]);
    assert.deepEqual(other.desktops, [mine]);
    b.setMaximize(false, false);
    h.flush();
    assert.deepEqual(ws.desktops, [home, mine]);
    assert.deepEqual(b.desktops, [mine]);
    assert.equal(mine.name, "Mine");
});

test("nothing moves if the new last desktop cannot be created", () => {
    const { ws, home, pos, maximize } = setupRows({ desktopLimit: 3 });
    const a1 = maximize("a1"), a2 = maximize("a2");
    assert.deepEqual([pos(a2), pos(a1)], [2, 3]);
    const a3 = maximize("a3");
    assert.deepEqual([pos(a2), pos(a1)], [2, 3]);
    assert.deepEqual(a3.desktops, [home]);
    assert.equal(ws.desktops.length, 3);
});

test("a window that is still on its way is not moved on", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    ws.setActivity("B");
    maximize("b1");
    ws.setActivity("A");
    ws.currentDesktop = home;
    const a1 = h.addWindow("a1"), a2 = h.addWindow("a2");
    a1.setMaximize(true, true);
    ws.currentDesktop = home;
    a2.setMaximize(true, true);
    h.flush();
    assert.deepEqual([pos(a1), pos(a2)], [2, 3]);
    assert.equal(ws.desktops.length, 3);
});

test("a window that is on several activities is not moved on", () => {
    const { h, ws, pos, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("C");
    maximize("c0");
    maximize("c1");
    ws.setActivity("A");
    a2.setActivities("A", "B");
    h.flush();
    assert.deepEqual([pos(a2), pos(a1)], [2, 3]);
    const w = maximize("w");
    assert.deepEqual([pos(a2), pos(a1), pos(w)], [2, 3, 4]);
});

test("a gap that could not be closed is closed once nothing is in the way anymore", () => {
    const { h, ws, pos, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("B");
    maximize("b1");
    maximize("b2");
    ws.setActivity("A");
    ws.currentDesktop = a1.desktops[0];
    const companion = h.addWindow("companion", false, "a1");
    ws.currentDesktop = a2.desktops[0];
    a2.close();
    h.flush();
    assert.equal(pos(a1), 3, "It cannot move back with a second window on its desktop");
    companion.close();
    h.flush();
    assert.equal(pos(a1), 2);
    assert.equal(ws.desktops.length, 3);
});

test("closing a regular window that was moved to a shared desktop closes the gap", () => {
    const { h, ws, home, pos, maximize } = setupRows();
    maximize("a1");
    maximize("a2");
    ws.setActivity("B");
    const regular = ws.windowList().find(w => w.internalId === "regularB");
    regular.desktops = [ws.desktops[1]];
    const b = maximize("b");
    assert.equal(pos(b), 3, "The desktop before it is not free");
    regular.close();
    h.flush();
    assert.equal(pos(b), 2);
});

test("the first desktop is not shared", () => {
    const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A" }), ws = h.workspace, first = ws.currentDesktop;
    const a = h.addWindow("a");
    a.setMaximize(true, true);
    h.flush();
    // Dropped on the empty first desktop, the window takes it.
    startDrag(a);
    ws.currentDesktop = first;
    a.desktops = [first];
    finishDrag(a, false);
    h.flush();
    assert.deepEqual(ws.desktops, [first]);
    assert.equal(first.name, "a");
    ws.setActivity("B");
    const b = h.addWindow("b", false, "b", true);
    h.flush();
    assert.equal(ws.desktops[0], first);
    assert.equal(ws.desktops.length, 2);
    assert.deepEqual(b.desktops, [ws.desktops[1]]);
});

for (const action of ["restore", "maximize", "close"])
{
    test(`a window of another activity does not switch desktops: ${action}`, () => {
        const { h, ws, home, maximize } = setupRows();
        const a = maximize("a");
        const shared = a.desktops[0];
        ws.createDesktop(2, "D3");
        const d3 = ws.desktops[2];
        ws.setActivity("B");
        if (action === "restore")
        {
            ws.currentDesktop = d3;
            a.setMaximize(false, false);
        }
        else if (action === "maximize")
        {
            const b = h.addWindow("b");
            ws.setActivity("A");
            ws.currentDesktop = d3;
            b.setMaximize(true, true);
        }
        else
        {
            maximize("b");
            ws.currentDesktop = shared;
            a.close();
        }
        h.flush();
        assert.equal(ws.currentDesktop, action === "close" ? shared : d3);
    });
}

test("a window of the same app in another activity does not open a desktop for the app", () => {
    const { h, ws, home, maximize } = setupRows();
    const a = maximize("a", "app");
    ws.setActivity("B");
    const b = maximize("b", "other");
    assert.deepEqual(b.desktops, a.desktops);
    const w = h.addWindow("w", false, "app");
    h.flush();
    assert.deepEqual(w.desktops, [home]);
});

test("a window that joins an activity where its desktop is taken gets its own desktop", () => {
    const { h, ws, pos, maximize } = setupRows();
    const a = maximize("a");
    const shared = a.desktops[0];
    ws.setActivity("B");
    const b = maximize("b");
    a.setActivities("B");
    h.flush();
    assert.deepEqual(b.desktops, [shared]);
    assert.equal(shared.name, "b");
    assert.equal(ws.desktops.length, 3);
    assert.deepEqual([pos(b), pos(a)].sort(), [2, 3]);
    assert.equal(a.desktops[0].name, "a");
});

test("a window that joins an activity where its desktop is free keeps it", () => {
    const { h, ws, home, maximize } = setupRows();
    const a = maximize("a");
    const own = a.desktops[0];
    a.setActivities("B");
    h.flush();
    assert.deepEqual(a.desktops, [own]);
    assert.deepEqual(ws.desktops, [home, own]);
});

test("the desktop of a window on all activities is not shared", () => {
    const { h, ws, pos, maximize } = setupRows();
    const a = maximize("a");
    a.setActivities();
    h.flush();
    ws.setActivity("B");
    const b = maximize("b");
    assert.equal(ws.desktops.length, 3);
    assert.notDeepEqual(b.desktops, a.desktops);
    assert.deepEqual([pos(b), pos(a)], [2, 3], "It is in this activity as well, so a desktop is inserted as usual");
});

test("removing a desktop that two activities share restores both windows", () => {
    const { h, ws, home, maximize } = setupRows();
    const a = maximize("a");
    ws.setActivity("B");
    const b = maximize("b");
    ws.removeDesktop(a.desktops[0]);
    h.flush();
    assert.deepEqual([a.desktops, b.desktops], [[home], [home]]);
    assert.deepEqual([a.maximizeMode, b.maximizeMode], [0, 0]);
    assert.deepEqual(ws.desktops, [home]);
});

test("a fullscreen window shares a desktop, too", () => {
    const { h, ws, home, maximize } = setupRows();
    const a = maximize("a");
    ws.setActivity("B");
    ws.currentDesktop = home;
    const b = h.addWindow("b");
    b.fullScreen = true;
    h.flush();
    assert.deepEqual(b.desktops, a.desktops);
    assert.equal(ws.desktops.length, 2);
    b.fullScreen = false;
    h.flush();
    assert.deepEqual(b.desktops, [home]);
    assert.deepEqual(ws.desktops, [home, a.desktops[0]]);
});

test("reuseOtherActivityDesktops switched off while running gives every window a desktop of its own", () => {
    const { h, ws, maximize } = setupRows();
    const a = maximize("a");
    ws.setActivity("B");
    const b = maximize("b");
    assert.deepEqual(b.desktops, a.desktops);
    h.reconfigure({ reuseOtherActivityDesktops: false });
    h.flush();
    assert.equal(ws.desktops.length, 3);
    assert.notDeepEqual(b.desktops, a.desktops);
    assert.deepEqual([a.maximizeMode, b.maximizeMode], [3, 3]);
});

test("reuseOtherActivityDesktops switched on while running shares desktops from then on", () => {
    const { h, ws, maximize } = setupRows({ reuseOtherActivityDesktops: false });
    const a = maximize("a");
    ws.setActivity("B");
    const b = maximize("b");
    assert.equal(ws.desktops.length, 3);
    h.reconfigure({ reuseOtherActivityDesktops: true });
    const c = maximize("c");
    assert.equal(ws.desktops.length, 3, "No desktop is added");
    assert.deepEqual(b.desktops, a.desktops, "The window that was there moves on to the desktop of the other activity");
    assert.equal(c.desktops[0], ws.desktops[1]);
});

test("another setting changed while running leaves shared desktops alone", () => {
    const { h, ws, maximize } = setupRows({ returnToOriginOnClose: true });
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("B");
    const b1 = maximize("b1");
    // b2 is maximized from the desktop of b1.
    const b2 = h.addWindow("b2", false, "b1");
    b2.setMaximize(true, true);
    h.flush();
    assert.deepEqual([b1.desktops, b2.desktops], [a2.desktops, a1.desktops]);
    h.reconfigure({ debugMode: true });
    h.flush();
    assert.equal(ws.desktops.length, 3);
    assert.deepEqual([b1.desktops, b2.desktops], [a2.desktops, a1.desktops]);
    ws.currentDesktop = b2.desktops[0];
    b2.close();
    h.flush();
    assert.equal(ws.currentDesktop, b1.desktops[0], "b2 still knows where it came from");
});

test("reuseOtherActivityDesktops switched on while running follows a window that was there before to another activity", () => {
    const { h, ws, maximize } = setupRows({ reuseOtherActivityDesktops: false });
    const a = maximize("a");
    h.reconfigure({ reuseOtherActivityDesktops: true });
    ws.setActivity("B");
    const b = maximize("b");
    assert.deepEqual(b.desktops, a.desktops);
    a.setActivities("B");
    h.flush();
    assert.equal(ws.desktops.length, 3, "Its desktop is taken in the activity it joins");
    assert.notDeepEqual(a.desktops, b.desktops);
});

test("reuseOtherActivityDesktops switched on while running names a shared desktop after the window of the current activity", () => {
    const { h, ws, maximize } = setupRows({ reuseOtherActivityDesktops: false });
    h.reconfigure({ reuseOtherActivityDesktops: true });
    const a = maximize("a");
    const shared = a.desktops[0];
    ws.setActivity("B");
    const b = maximize("b");
    assert.deepEqual(b.desktops, [shared]);
    assert.equal(shared.name, "b");
    ws.setActivity("A");
    assert.equal(shared.name, "a");
});

test("without reuseOtherActivityDesktops activities make no difference", () => {
    const { h, ws, home, maximize } = setupRows({ reuseOtherActivityDesktops: false });
    const a = maximize("a");
    ws.setActivity("B");
    const w = h.addWindow("w");
    assert.deepEqual(w.desktops, [home], "The dedicated desktop is exclusive in every activity");
    const b = maximize("b");
    assert.equal(ws.desktops.length, 3);
    assert.notDeepEqual(b.desktops, a.desktops);
});

test("the panel follows the dedicated desktops of the current activity", () => {
    const { h, ws, maximize } = setupRows({ enablePanelVisibility: true });
    const mode = () => h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1];
    const a = maximize("a");
    assert.equal(mode(), "dodgewindows");
    ws.setActivity("B");
    assert.equal(mode(), "none", "The desktop is empty in this activity");
    ws.setActivity("A");
    assert.equal(mode(), "dodgewindows");
    a.setActivities("B");
    h.flush();
    assert.equal(mode(), "none");
});

test("the panel is updated when a desktop that stays is no longer pending", () => {
    const { h, ws, maximize } = setupRows({ enablePanelVisibility: true });
    const mode = () => h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1];
    const a = maximize("a");
    const shared = a.desktops[0];
    ws.setActivity("B");
    maximize("b");
    // In a third activity the desktop is empty. A window of another activity
    // is restored in the background, and the desktop stays for the third one.
    ws.setActivity("C");
    ws.currentDesktop = shared;
    assert.equal(mode(), "none");
    a.setMaximize(false, false);
    h.flush();
    assert.equal(ws.currentDesktop, shared);
    assert.equal(mode(), "none");
});

test("the panel is updated when a window moves back to the current desktop", () => {
    const { h, ws, pos, maximize } = setupRows({ enablePanelVisibility: true });
    const mode = () => h.panelCalls.at(-1).at(-1).match(/hiding = "(\w+)"/)[1];
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("B");
    maximize("b1");
    maximize("b2");
    ws.setActivity("A");
    // Closed from elsewhere, so that the view stays on its desktop.
    ws.currentDesktop = a2.desktops[0];
    const stay = ws.currentDesktop;
    ws.setActivity("B");
    ws.setActivity("A");
    a2.minimized = true;
    a2.minimizedChanged.emit();
    ws.currentDesktop = stay;
    h.flush();
    assert.equal(pos(a1), 2);
    assert.equal(ws.currentDesktop, a1.desktops[0]);
    assert.equal(mode(), "dodgewindows");
});

// The script starts with "app" on a second desktop that is named after it, as
// after a reload.
function setupStarted(prepare, config = {})
{
    const s = {};
    s.h = setup(700, false, { ...config, before(ws, addWindow) {
        s.home = ws.currentDesktop;
        ws.createDesktop(1, "app");
        s.d2 = ws.desktops[1];
        ws.currentDesktop = s.d2;
        s.w = addWindow("app");
        prepare(s, ws, addWindow);
    } });
    s.ws = s.h.workspace;
    return s;
}

test("a maximized window alone on a desktop keeps it as dedicated desktop when the script starts", () => {
    const { h, ws, home, d2, w } = setupStarted(s => s.w.setMaximize(true, true));
    const intruder = h.addWindow("intruder");
    h.flush();
    assert.deepEqual(intruder.desktops, [home], "The desktop is exclusive");
    ws.currentDesktop = d2;
    w.fullScreenChanged.emit();
    h.flush();
    assert.deepEqual(w.desktops, [d2], "The window still counts as maximized");
    w.setMaximize(false, false);
    h.flush();
    assert.deepEqual(ws.desktops, [home]);
    assert.deepEqual(w.desktops, [home]);
});

test("a fullscreen window alone on a desktop keeps it when the script starts", () => {
    const { h, ws, home, w } = setupStarted(s => { s.w.fullScreen = true; });
    w.fullScreen = false;
    h.flush();
    assert.deepEqual(ws.desktops, [home]);
});

for (const exclusive of [true, false])
{
    test(`a regular window that may share the desktop does not keep it from being taken at start: exclusiveDesktops=${exclusive}`, () => {
        const { h, ws, home, d2, w } = setupStarted((s, ws, addWindow) => {
            s.w.setMaximize(true, true);
            // With exclusive desktops, only windows of the same app open there.
            s.companion = addWindow("companion", false, exclusive ? "app" : "other");
        }, { exclusiveDesktops: exclusive });
        ws.currentDesktop = d2;
        w.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home], "It was the dedicated desktop and is removed");
        assert.deepEqual(w.desktops, [home]);
    });
}

for (const reason of ["first desktop", "own name", "not alone", "two maximized windows", "not maximized", "minimized", "several monitors"])
{
    test(`a desktop is not taken when the script starts: ${reason}`, () => {
        const { h, ws, home, d2, w } = setupStarted((s, ws, addWindow) => {
            if (reason === "first desktop")
            {
                s.w.desktops = [s.home];
                s.home.name = "app";
            }
            // A desktop the user set up, with a single maximized window on it.
            if (reason === "own name") s.d2.name = "Mail";
            if (reason === "not alone") addWindow("other");
            if (reason === "two maximized windows") addWindow("second", false, "app").setMaximize(true, true);
            if (reason !== "not maximized") s.w.setMaximize(true, true);
            if (reason === "minimized") s.w.minimized = true;
            if (reason === "several monitors") ws.screens.push({});
        }, { enableIfOnlyOne: reason === "several monitors" });
        assert.equal(d2.name, reason === "own name" ? "Mail" : "app");
        ws.currentDesktop = w.desktops[0];
        const later = h.addWindow("later");
        h.flush();
        assert.deepEqual(later.desktops, w.desktops, "The desktop is a regular one");
        assert.deepEqual(ws.desktops, [home, d2]);
    });
}

for (const perActivity of [true, false])
{
    test(`windows of other activities on the desktop when the script starts: reuseOtherActivityDesktops=${perActivity}`, () => {
        const { h, ws, home, d2, w } = setupStarted((s, ws, addWindow) => {
            s.w.setMaximize(true, true);
            s.other = addWindow("other");
            s.other.activities = ["B"];
            s.other.setMaximize(true, true);
            // A shared desktop carries the title of one of its windows.
            s.d2.name = "other";
        }, { activity: "A", reuseOtherActivityDesktops: perActivity });
        w.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home, d2]);
        assert.equal(d2.name, "other");
        assert.deepEqual(w.desktops, [perActivity ? home : d2], perActivity
            ? "Both windows had it as their dedicated desktop, and the other activity keeps it"
            : "It is a regular desktop that holds two windows");
    });
}

test("the origin is the window that was there, also after it moved on to make room", () => {
    const h = setup(700, false, { reuseOtherActivityDesktops: true, returnToOriginOnClose: true, activity: "A" });
    const ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    const app = h.addWindow("app");
    app.setMaximize(true, true);
    h.flush();
    // A window of another activity shares the desktop, so no desktop is
    // inserted before it and "app" moves on instead.
    ws.setActivity("B");
    ws.currentDesktop = home;
    h.addWindow("regularB");
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(b.desktops, app.desktops);
    ws.setActivity("A");
    ws.currentDesktop = app.desktops[0];
    const other = h.addWindow("other", false, "other", true);
    h.flush();
    assert.deepEqual([other.desktops, app.desktops], [[ws.desktops[1]], [ws.desktops[2]]]);
    other.close();
    h.flush();
    assert.equal(ws.currentDesktop, app.desktops[0]);
    assert.equal(ws.desktops.indexOf(app.desktops[0]), 1, "And the row has closed up again");
});

test("closing a window that took a desktop where it opened goes to a regular desktop", () => {
    const h = setup(700, false, { reuseOtherActivityDesktops: true, returnToOriginOnClose: true, activity: "A" });
    const ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    const a = h.addWindow("a");
    a.setMaximize(true, true);
    h.flush();
    ws.setActivity("B");
    const b = h.addWindow("b", false, "b", true);
    h.flush();
    assert.deepEqual(b.desktops, a.desktops);
    b.close();
    assert.equal(ws.currentDesktop, home);
});

test("a window that takes the desktop it is on forgets where it once came from", () => {
    const { h, ws, home, pos, maximize } = setupRows({ returnToOriginOnClose: true });
    const a1 = maximize("a1");
    maximize("a2");
    ws.setActivity("B");
    const x = maximize("x");
    const w = h.addWindow("w", false, "x");
    w.setMaximize(true, true);
    h.flush();
    assert.deepEqual([pos(x), pos(w)], [2, 3], "It came from the desktop of the first window of its app");
    w.setMaximize(false, false);
    h.flush();
    assert.deepEqual(w.desktops, [home]);
    // Later it is moved to a desktop that only the other activity has, and
    // maximized there.
    ws.currentDesktop = a1.desktops[0];
    w.desktops = [a1.desktops[0]];
    w.setMaximize(true, true);
    h.flush();
    assert.deepEqual(w.desktops, a1.desktops);
    w.close();
    assert.equal(ws.currentDesktop, home);
});

test("without returnToOriginOnClose closing a window goes to a regular desktop", () => {
    const h = setup(), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    const app = h.addWindow("app");
    app.setMaximize(true, true);
    h.flush();
    const viewer = h.addWindow("viewer", false, "app");
    viewer.fullScreen = true;
    h.flush();
    viewer.close();
    assert.equal(ws.currentDesktop, home);
});

for (const mode of ["fullscreen", "maximized"])
{
    test(`closing a ${mode} window returns to the desktop it came from`, () => {
        const h = setup(700, false, { returnToOriginOnClose: true }), ws = h.workspace, home = ws.currentDesktop;
        h.addWindow("regular");
        const app = h.addWindow("app");
        app.setMaximize(true, true);
        h.flush();
        const appDesktop = ws.currentDesktop;
        const viewer = h.addWindow("viewer", false, "app");
        assert.deepEqual(viewer.desktops, [appDesktop], "The same app may open on the dedicated desktop");
        if (mode === "fullscreen") viewer.fullScreen = true;
        else viewer.setMaximize(true, true);
        h.flush();
        assert.equal(ws.desktops.length, 3);
        ws.currentDesktop = home;
        ws.currentDesktop = viewer.desktops[0];
        viewer.close();
        assert.equal(ws.currentDesktop, appDesktop);
        assert.equal(ws.desktops.length, 2);
    });
}

for (const opens of ["maximized", "regular"])
{
    test(`closing a window of another app that was opened from a dedicated desktop: opens ${opens}`, () => {
        const h = setup(700, false, { returnToOriginOnClose: true }), ws = h.workspace, home = ws.currentDesktop;
        h.addWindow("regular");
        const app = h.addWindow("app");
        app.setMaximize(true, true);
        h.flush();
        const appDesktop = ws.currentDesktop;
        const other = h.addWindow("other", false, "other", opens === "maximized");
        if (opens === "regular")
        {
            // Another app is moved to a regular desktop, where it lives until
            // it is maximized by hand.
            assert.equal(ws.currentDesktop, home);
            assert.deepEqual(other.desktops, [home]);
            other.setMaximize(true, true);
        }
        h.flush();
        assert.equal(ws.desktops.length, 3);
        other.close();
        assert.equal(ws.currentDesktop, opens === "maximized" ? appDesktop : home);
        assert.deepEqual(ws.desktops, [home, appDesktop]);
    });
}

test("the origin is the window that was there, wherever it is by now", () => {
    const h = setup(700, false, { returnToOriginOnClose: true }), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    const app = h.addWindow("app");
    app.setMaximize(true, true);
    h.flush();
    const viewer = h.addWindow("viewer", false, "app");
    viewer.fullScreen = true;
    h.flush();
    // The window it came from is dragged to another desktop.
    ws.createDesktop(ws.desktops.length, "Empty");
    const empty = ws.desktops.at(-1);
    startDrag(app);
    ws.currentDesktop = empty;
    app.desktops = [empty];
    finishDrag(app, false);
    h.flush();
    assert.deepEqual(app.desktops, [empty]);
    ws.currentDesktop = viewer.desktops[0];
    viewer.close();
    assert.equal(ws.currentDesktop, empty);
});

test("closing a window whose origin became a dedicated desktop that is being removed goes to a regular desktop", () => {
    const h = setup(700, false, { returnToOriginOnClose: true }), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    ws.createDesktop(1, "Second");
    const second = ws.desktops[1];
    ws.currentDesktop = second;
    const w = h.addWindow("w");
    w.setMaximize(true, true);
    h.flush();
    const own = w.desktops[0];
    // Another window takes the desktop it came from and gives it up again.
    ws.currentDesktop = home;
    const z = h.addWindow("z");
    z.setMaximize(true, true);
    h.flush();
    startDrag(z);
    ws.currentDesktop = second;
    z.desktops = [second];
    finishDrag(z, false);
    h.flush();
    assert.deepEqual(z.desktops, [second]);
    z.setMaximize(false, false);
    ws.currentDesktop = own;
    w.close();
    assert.equal(ws.currentDesktop, home);
    h.flush();
    assert.equal(ws.currentDesktop, home);
});

test("closing a window whose origin is being removed goes to a regular desktop", () => {
    const h = setup(700, false, { returnToOriginOnClose: true }), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    const app = h.addWindow("app");
    app.setMaximize(true, true);
    h.flush();
    const viewer = h.addWindow("viewer", false, "app");
    viewer.fullScreen = true;
    h.flush();
    const viewerDesktop = viewer.desktops[0];
    // The origin is retired once the restore animation is over.
    app.setMaximize(false, false);
    ws.currentDesktop = viewerDesktop;
    viewer.close();
    assert.equal(ws.currentDesktop, home);
    h.flush();
    assert.deepEqual(ws.desktops, [home]);
    assert.equal(ws.currentDesktop, home);
});

test("closing a window on an adopted drop target goes to a regular desktop", () => {
    const h = setup(700, false, { returnToOriginOnClose: true }), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    const app = h.addWindow("app");
    app.setMaximize(true, true);
    h.flush();
    const appDesktop = ws.currentDesktop;
    const viewer = h.addWindow("viewer", false, "app");
    viewer.setMaximize(true, true);
    h.flush();
    ws.createDesktop(ws.desktops.length, "Empty");
    const empty = ws.desktops.at(-1);
    startDrag(viewer);
    ws.currentDesktop = empty;
    viewer.desktops = [empty];
    finishDrag(viewer, false);
    h.flush();
    assert.deepEqual(viewer.desktops, [empty]);
    assert.deepEqual(ws.desktops, [home, appDesktop, empty]);
    viewer.close();
    assert.equal(ws.currentDesktop, home, "The desktop it was first maximized from is not its origin anymore");
});

test("closing a window whose origin is gone goes to a regular desktop", () => {
    const h = setup(700, false, { returnToOriginOnClose: true }), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regular");
    const app = h.addWindow("app");
    app.setMaximize(true, true);
    h.flush();
    const viewer = h.addWindow("viewer", false, "app");
    viewer.fullScreen = true;
    h.flush();
    const viewerDesktop = viewer.desktops[0];
    app.close();
    ws.currentDesktop = viewerDesktop;
    viewer.close();
    assert.equal(ws.currentDesktop, home);
});

function startDrag(w)
{
    w.move = true;
    w.interactiveMoveResizeStarted.emit();
    w.setMaximize(false, false);
}

function finishDrag(w, maximizeFirst)
{
    w.move = false;
    if (maximizeFirst) w.setMaximize(true, true);
    w.interactiveMoveResizeFinished.emit();
    if (!maximizeFirst) w.setMaximize(true, true);
}

for (const option of [true, false])
{
    test(`a drop on the first desktop does not take it while another activity uses it: reuseOtherActivityDesktops=${option}`, () => {
        const h = setup(700, false, { reuseOtherActivityDesktops: option, activity: "A" }), ws = h.workspace, d1 = ws.currentDesktop;
        const other = h.addWindow("other");
        ws.setActivity("B");
        const regular = h.addWindow("regular"), w = h.addWindow("b");
        w.setMaximize(true, true);
        h.flush();
        regular.close();
        startDrag(w);
        ws.currentDesktop = d1;
        w.desktops = [d1];
        finishDrag(w, false);
        h.flush();
        assert.equal(ws.desktops[0], d1);
        assert.equal(d1.name, "User desktop");
        assert.deepEqual(other.desktops, [d1]);
        assert.equal(ws.desktops.length, 2);
        assert.notEqual(w.desktops[0], d1);
    });
}

test("a shared desktop is named after the window that is left when the other one is dragged away", () => {
    const h = setup(700, false, { reuseOtherActivityDesktops: true, activity: "A" }), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("regularA");
    const a = h.addWindow("a");
    a.setMaximize(true, true);
    h.flush();
    const shared = a.desktops[0];
    ws.createDesktop(1, "Empty");
    const empty = ws.desktops[1];
    ws.setActivity("B");
    ws.currentDesktop = home;
    h.addWindow("regularB");
    const b = h.addWindow("b");
    b.setMaximize(true, true);
    h.flush();
    assert.deepEqual(b.desktops, [shared]);
    ws.setActivity("A");
    assert.equal(shared.name, "a");
    ws.currentDesktop = shared;
    startDrag(a);
    ws.currentDesktop = empty;
    a.desktops = [empty];
    finishDrag(a, false);
    h.flush();
    assert.deepEqual(a.desktops, [empty]);
    assert.equal(shared.name, "b");
});

test("a dedicated window that is dragged away leaves no gap behind", () => {
    const { h, ws, pos, maximize } = setupRows();
    const a1 = maximize("a1"), a2 = maximize("a2");
    ws.setActivity("B");
    maximize("b1");
    maximize("b2");
    ws.setActivity("A");
    ws.createDesktop(ws.desktops.length, "Empty");
    const empty = ws.desktops.at(-1);
    ws.currentDesktop = a2.desktops[0];
    startDrag(a2);
    ws.currentDesktop = empty;
    a2.desktops = [empty];
    finishDrag(a2, false);
    h.flush();
    assert.equal(pos(a1), 2, "The window that followed moves back");
    assert.equal(pos(a2), 3, "The dragged window ends up behind it, at the end of the row");
    assert.equal(ws.desktops.length, 3);
});

for (const occupied of [false, true])
for (const maximizeFirst of [false, true])
{
    test(`drop from dedicated desktop: occupied=${occupied}, maximize first=${maximizeFirst}`, () => {
        const h = setup(), ws = h.workspace, target = ws.currentDesktop;
        if (occupied) h.addWindow("other");
        const w = h.addWindow("app");
        w.setMaximize(true, true);
        h.flush();
        const source = ws.currentDesktop;
        startDrag(w);
        assert.ok(ws.desktops.includes(source));
        ws.currentDesktop = target;
        w.desktops = [target];
        finishDrag(w, maximizeFirst);
        h.flush();
        assert.ok(!ws.desktops.includes(source));
        assert.equal(w.maximizeMode, 3);
        assert.equal(w.desktops[0] === target, !occupied);
        assert.equal(ws.desktops.length, occupied ? 2 : 1);
    });
}

for (const maximizeFirst of [false, true])
{
    test(`D2 to occupied D4 creates a new desktop and removes D2 (maximize first=${maximizeFirst})`, () => {
        const h = setup(700, false, { closeEmptyAfterDrag: true }), ws = h.workspace;
        for (let i = 1; i < 4; ++i) ws.createDesktop(i, `D${i + 1}`);
        const [d1, d2, d3, d4] = ws.desktops;
        const windows = ws.desktops.map((d, i) => {
            ws.currentDesktop = d;
            return h.addWindow(`app${i}`);
        });
        const w = windows[1];
        ws.currentDesktop = d2;
        startDrag(w);
        ws.currentDesktop = d4;
        w.desktops = [d4];
        finishDrag(w, maximizeFirst);
        h.flush();
        assert.ok(![d1, d2, d3, d4].includes(w.desktops[0]));
        assert.deepEqual(ws.desktops, [d1, d3, d4, w.desktops[0]]);
        assert.deepEqual(windows[3].desktops, [d4]);
        assert.equal(ws.currentDesktop, w.desktops[0]);
    });
}

for (const reason of ['incoming restore', 'minimized window', 'option disabled'])
{
    test(`vacated regular desktop survives: ${reason}`, () => {
        const h = setup(700, false, { closeEmptyAfterDrag: reason !== 'option disabled' }), ws = h.workspace;
        const target = ws.currentDesktop;
        ws.createDesktop(1, 'source');
        const source = ws.desktops[1];
        ws.currentDesktop = source;
        const w = h.addWindow('dragged');
        const other = reason !== 'option disabled' && h.addWindow('background');
        if (reason === 'incoming restore') { other.setMaximize(true, true); h.flush(); }
        if (reason === 'minimized window') other.minimized = true;
        ws.currentDesktop = source;
        startDrag(w);
        ws.currentDesktop = target;
        w.desktops = [target];
        w.move = false;
        w.interactiveMoveResizeFinished.emit();
        if (reason === 'incoming restore') {
            ws.currentDesktop = other.desktops[0];
            other.setMaximize(false, false);
            assert.equal(ws.currentDesktop, source);
            assert.equal(other.onAllDesktops, true);
            ws.currentDesktop = target;
        }
        h.flush();
        assert.deepEqual(ws.desktops, [target, source]);
        assert.deepEqual(w.desktops, [target]);
        if (other) assert.deepEqual(other.desktops, [source]);
    });
}

function dragToDesktop(h, w, desktop, maximizeFirst)
{
    startDrag(w);
    h.workspace.currentDesktop = desktop;
    w.desktops = [desktop];
    if (maximizeFirst === undefined)
    {
        w.move = false;
        w.interactiveMoveResizeFinished.emit();
    }
    else finishDrag(w, maximizeFirst);
    h.flush();
}

test("dragging a regular window does not change how it maximizes later", () => {
    const h = setup(), ws = h.workspace;
    ws.createDesktop(1, "D2");
    const d2 = ws.desktops[1], w = h.addWindow("app");
    dragToDesktop(h, w, d2);
    assert.deepEqual(w.desktops, [d2]);
    w.setMaximize(true, true);
    h.flush();
    assert.equal(ws.desktops.length, 3, "A later maximize still gets a dedicated desktop");
    assert.notEqual(w.desktops[0], d2);
});

test("a maximized window dropped unmaximized gets a dedicated desktop when maximized later", () => {
    const h = setup(), ws = h.workspace, regular = ws.currentDesktop, w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    dragToDesktop(h, w, regular);
    assert.deepEqual(ws.desktops, [regular]);
    w.setMaximize(true, true);
    h.flush();
    assert.equal(ws.desktops.length, 2);
    assert.notEqual(w.desktops[0], regular);
});

for (const maximizeFirst of [false, true])
{
    test(`an empty drop target becomes the dedicated desktop (maximize first=${maximizeFirst})`, () => {
        const h = setup(), ws = h.workspace, home = ws.currentDesktop;
        h.addWindow("other");
        const w = h.addWindow("app");
        w.setMaximize(true, true);
        h.flush();
        const dedicated = ws.currentDesktop;
        ws.createDesktop(2, "empty");
        const empty = ws.desktops[2];
        dragToDesktop(h, w, empty, maximizeFirst);
        assert.deepEqual(ws.desktops, [home, empty], "The old dedicated desktop is removed, no new one is created");
        assert.ok(!ws.desktops.includes(dedicated));
        assert.deepEqual(w.desktops, [empty]);
        assert.equal(empty.name, "app", "The adopted desktop is named like a dedicated one");
        const intruder = h.addWindow("intruder");
        h.flush();
        assert.deepEqual(intruder.desktops, [home], "The adopted desktop is exclusive");
        ws.currentDesktop = empty;
        w.setMaximize(false, false);
        h.flush();
        assert.deepEqual(ws.desktops, [home], "Restoring removes the adopted desktop");
        assert.deepEqual(w.desktops, [home]);
    });
}

test("a drop target holding a minimized window is not adopted", () => {
    const h = setup(), ws = h.workspace, home = ws.currentDesktop;
    h.addWindow("other");
    const w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    ws.createDesktop(2, "target");
    const target = ws.desktops[2];
    ws.currentDesktop = target;
    const hidden = h.addWindow("hidden");
    hidden.minimized = true;
    ws.currentDesktop = w.desktops[0];
    dragToDesktop(h, w, target, false);
    assert.equal(ws.desktops.length, 3);
    assert.ok(![home, target].includes(w.desktops[0]), "The window gets a new dedicated desktop");
    assert.deepEqual(hidden.desktops, [target]);
});

test("cancelled drag preserves the original dedicated desktop", () => {
    const h = setup(), ws = h.workspace, regular = ws.currentDesktop, w = h.addWindow("app");
    w.setMaximize(true, true);
    h.flush();
    const dedicated = ws.currentDesktop;
    startDrag(w);
    ws.currentDesktop = regular;
    w.desktops = [regular];
    ws.currentDesktop = dedicated;
    w.desktops = [dedicated];
    finishDrag(w, false);
    h.flush();
    assert.deepEqual(ws.desktops, [regular, dedicated]);
    assert.deepEqual(w.desktops, [dedicated]);
});

for (const delay of [0, 700])
{
    test(`skipTaskbar windows stay on the current dedicated desktop without being managed (${delay} ms)`, () => {
        const h = setup(delay), owner = h.addWindow("owner");
        owner.setMaximize(true, true);
        h.flush();
        const dedicated = h.workspace.currentDesktop;
        const overlay = h.addWindow("overlay", true);
        h.workspace.windowActivated.emit(overlay);
        overlay.setMaximize(true, true);
        overlay.fullScreen = true;
        h.flush();
        assert.equal(h.workspace.currentDesktop, dedicated);
        assert.equal(overlay.desktops[0], dedicated);
        assert.equal(owner.desktops[0], dedicated);
        assert.equal(h.workspace.desktops.length, 2);
        overlay.close();
        assert.equal(h.workspace.desktops.length, 2);
    });

    test(`manual removal unmaximizes its window and permits later maximize (${delay} ms)`, () => {
        const h = setup(delay), w = h.addWindow("first");
        w.setMaximize(true, true);
        h.flush();
        h.workspace.removeDesktop(h.workspace.currentDesktop);
        assert.equal(h.workspace.desktops.length, 1);
        w.captionChanged.emit();
        assert.equal(w.maximizeMode, 0, "Removing the desktop must unmaximize its window");
        w.setMaximize(true, true);
        h.flush();
        assert.equal(h.workspace.desktops.length, 2);
        assert.equal(w.desktops[0], h.workspace.currentDesktop);
        w.close();
        assert.equal(h.workspace.desktops.length, 1);
    });
}

test("desktop creation failure never restores onto another app's desktop", () => {
    const config = {};
    const h = setup(0, false, config), first = h.addWindow("first"), second = h.addWindow("second");
    const regular = h.workspace.currentDesktop;
    first.setMaximize(true, true);
    const dedicated = h.workspace.currentDesktop;
    second.setMaximize(true, true);
    const other = h.workspace.currentDesktop;
    h.workspace.removeDesktop(regular);
    config.desktopLimit = h.workspace.desktops.length;
    h.workspace.currentDesktop = dedicated;
    assert.throws(() => first.setMaximize(false, false), /Cannot create an unmanaged desktop/);
    assert.equal(first.desktops[0], dedicated);
    assert.equal(h.workspace.currentDesktop, dedicated);
    assert.equal(second.desktops[0], other);
    assert.equal(second.maximizeMode, 3);
    first.close();
    assert.equal(h.workspace.desktops.length, 2, "Closing the source frees capacity for a regular desktop");
    assert.notEqual(h.workspace.currentDesktop, other);
    assert.equal(second.maximizeMode, 3);
});

for (const moveToLast of [false, true])
{
    test(`a window stays put when its dedicated desktop cannot be created (moveToLast=${moveToLast})`, () => {
        const config = { moveToLast };
        const h = setup(0, false, config), w = h.addWindow("app");
        const regular = h.workspace.currentDesktop;
        h.workspace.createDesktop(1, "Another user desktop");
        const other = h.workspace.desktops[1];
        config.desktopLimit = h.workspace.desktops.length;
        w.setMaximize(true, true);
        assert.equal(w.desktops[0], regular, "The window must not move onto an existing desktop");
        assert.equal(h.workspace.currentDesktop, regular);
        w.setMaximize(false, false);
        assert.deepEqual(h.workspace.desktops, [regular, other], "User desktops must survive the restore");
        delete config.desktopLimit;
        w.setMaximize(true, true);
        assert.equal(h.workspace.desktops.length, 3, "Management resumes once a desktop can be created");
        assert.equal(w.desktops[0], h.workspace.currentDesktop);
        w.close();
        assert.deepEqual(h.workspace.desktops, [regular, other]);
    });
}

test("manual removal during animation finishes on a surviving desktop", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(w.maximizeMode, 0);
    assert.equal(w.onAllDesktops, false);
    assert.equal(w.desktops[0], h.workspace.currentDesktop);
    assert.equal(h.workspace.desktops.length, 1);
});

test("an old move cannot override a replacement created before its timer fires", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    w.setMaximize(true, true);
    const replacement = h.workspace.currentDesktop;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(w.desktops[0], replacement);
});

test("removal during restore does not remove the same desktop twice", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    const dedicated = h.workspace.currentDesktop;
    w.setMaximize(false, false);
    h.workspace.removeDesktop(dedicated);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("closing during animation leaves no callback touching the closed window", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    w.close();
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("normal maximize and restore still clean up", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    w.setMaximize(false, false);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
    assert.equal(w.desktops[0], h.workspace.currentDesktop);
});

test("superseding a restore still cleans up its old dedicated desktop", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    w.setMaximize(false, false);
    w.setMaximize(true, true);
    const replacement = h.workspace.currentDesktop;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(w.desktops[0], replacement);
});

test("removing one managed desktop leaves other managed windows working", () => {
    const h = setup(), first = h.addWindow("first");
    first.setMaximize(true, true);
    h.flush();
    const removed = h.workspace.currentDesktop;
    const second = h.addWindow("second");
    second.setMaximize(true, true);
    h.flush();
    const remaining = h.workspace.currentDesktop;
    h.workspace.removeDesktop(removed);
    first.captionChanged.emit();
    second.captionChanged.emit();
    assert.equal(first.maximizeMode, 0);
    assert.equal(second.maximizeMode, 3);
    assert.equal(second.desktops[0], remaining);
    assert.equal(first.desktops[0], h.workspace.desktops[0], "Restored windows belong on a regular desktop");
    assert.notEqual(first.desktops[0], remaining, "The other app's dedicated desktop must remain exclusive");
    second.setMaximize(false, false);
    h.flush();
    assert.equal(h.workspace.desktops.length, 1);
});

test("deleting the last managed desktop restores onto a regular desktop, not its managed neighbor", () => {
    const h = setup(), first = h.addWindow("first");
    const regular = h.workspace.currentDesktop;
    first.setMaximize(true, true);
    h.flush();
    const firstDesktop = h.workspace.currentDesktop;
    const second = h.addWindow("second");
    second.setMaximize(true, true);
    h.flush();
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(second.maximizeMode, 0);
    assert.equal(second.desktops[0], regular);
    assert.equal(h.workspace.currentDesktop, regular);
    assert.equal(first.maximizeMode, 3);
    assert.equal(first.desktops[0], firstDesktop);
    assert.equal(h.workspace.desktops.length, 2);
});

test("fullscreen management resumes after manual desktop removal", () => {
    const h = setup(), w = h.addWindow("first");
    w.fullScreen = true;
    h.flush();
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    assert.equal(w.fullScreen, false);
    w.fullScreen = true;
    h.flush();
    assert.equal(h.workspace.desktops.length, 2);
    w.close();
    assert.equal(h.workspace.desktops.length, 1);
});

test("removing a fullscreen maximized desktop does not recreate it during restoration", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    w.fullScreen = true;
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(w.fullScreen, false);
    assert.equal(w.maximizeMode, 0);
    assert.equal(h.workspace.desktops.length, 1);
});

test("Wayland fullscreen restoration waits for the client without recreating a desktop", () => {
    const h = setup(700, true), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.flush();
    w.fullScreen = true;
    h.flush();
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    assert.equal(w.fullScreen, true, "Fullscreen is still reported until the client commits");
    assert.equal(h.workspace.desktops.length, 1);
    h.flush();
    assert.equal(w.fullScreen, false);
    assert.equal(w.maximizeMode, 0);
    assert.equal(h.workspace.desktops.length, 1);
});

test("a cancelled animation cannot move the restored window after the user switches desktops", () => {
    const h = setup(), w = h.addWindow("first");
    w.setMaximize(true, true);
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    assert.equal(w.onAllDesktops, false);
    const survivor = w.desktops[0];
    h.workspace.createDesktop(1, "Another desktop");
    h.workspace.currentDesktop = h.workspace.desktops[1];
    h.flush();
    assert.equal(w.desktops[0], survivor);
    assert.equal(w.maximizeMode, 0);
});

for (const delay of [0, 700])
{
    test(`background removal preserves the active managed desktop (${delay} ms)`, () => {
        const h = setup(delay), first = h.addWindow("first");
        const regular = h.workspace.currentDesktop;
        first.setMaximize(true, true);
        h.flush();
        const removed = h.workspace.currentDesktop;
        const second = h.addWindow("second");
        second.setMaximize(true, true);
        h.flush();
        const active = h.workspace.currentDesktop;
        h.workspace.removeDesktop(removed);
        h.flush();
        assert.equal(h.workspace.currentDesktop, active);
        assert.equal(first.maximizeMode, 0);
        assert.equal(first.desktops[0], regular);
        assert.equal(second.maximizeMode, 3);
        assert.equal(second.desktops[0], active);
    });

    for (const useAbsoluteEnds of [false, true])
    {
        test(`removal creates a regular desktop when all survivors are managed (${delay} ms, absolute=${useAbsoluteEnds})`, () => {
            const h = setup(delay, false, { useAbsoluteEnds });
            const regular = h.workspace.currentDesktop;
            const first = h.addWindow("first"), second = h.addWindow("second");
            first.setMaximize(true, true);
            h.flush();
            const active = h.workspace.currentDesktop;
            second.setMaximize(true, true);
            h.flush();
            const removed = h.workspace.currentDesktop;
            h.workspace.removeDesktop(regular);
            h.workspace.currentDesktop = active;
            h.workspace.removeDesktop(removed);
            h.flush();
            assert.equal(h.workspace.currentDesktop, active);
            assert.equal(second.maximizeMode, 0);
            assert.notEqual(second.desktops[0], active);
            assert.equal(h.workspace.desktops.length, 2);
            assert.equal(first.maximizeMode, 3);
            assert.equal(first.desktops[0], active);
        });

        test(`normal restore creates a regular desktop rather than reusing its source (${delay} ms, absolute=${useAbsoluteEnds})`, () => {
            const h = setup(delay, false, { useAbsoluteEnds });
            const regular = h.workspace.currentDesktop;
            const first = h.addWindow("first"), second = h.addWindow("second");
            first.setMaximize(true, true);
            h.flush();
            const dedicated = h.workspace.currentDesktop;
            second.setMaximize(true, true);
            h.flush();
            const other = h.workspace.currentDesktop;
            h.workspace.removeDesktop(regular);
            h.workspace.currentDesktop = dedicated;
            first.setMaximize(false, false);
            h.flush();
            assert.equal(first.maximizeMode, 0);
            assert.notEqual(first.desktops[0], other);
            assert.equal(first.desktops[0], h.workspace.currentDesktop);
            assert.equal(second.desktops[0], other);
            assert.equal(second.maximizeMode, 3);
            assert.equal(h.workspace.desktops.length, 2);
        });
    }

    test(`panel updates stay locked during another window's maximize (${delay} ms)`, () => {
        const h = setup(delay, false, { enablePanelVisibility: true });
        const first = h.addWindow("first"), second = h.addWindow("second");
        first.setMaximize(true, true);
        const removed = h.workspace.currentDesktop;
        second.setMaximize(true, true);
        const active = h.workspace.currentDesktop;
        h.workspace.removeDesktop(removed);
        const calls = h.panelCalls.length;
        if (delay) {
            assert.equal(h.locked, true);
            h.step(); // Cancelled first animation must not unlock the second.
            assert.equal(h.locked, true);
            assert.equal(h.panelCalls.length, calls);
        }
        h.flush();
        assert.equal(h.locked, false);
        assert.equal(h.workspace.currentDesktop, active);
        assert.equal(second.desktops[0], active);
        assert.match(h.panelCalls.at(-1).at(-1), /dodgewindows/);
    });
}

for (const noRegularDesktop of [false, true])
{
    test(`a deleted restore destination resolves a regular desktop (create=${noRegularDesktop})`, () => {
        const h = setup(), first = h.addWindow("first"), second = h.addWindow("second");
        const regular = h.workspace.currentDesktop;
        first.setMaximize(true, true);
        h.flush();
        const dedicated = h.workspace.currentDesktop;
        second.setMaximize(true, true);
        h.flush();
        const other = h.workspace.currentDesktop;
        h.workspace.currentDesktop = dedicated;
        first.setMaximize(false, false);
        if (!noRegularDesktop) h.workspace.createDesktop(h.workspace.desktops.length, "Spare regular");
        h.workspace.removeDesktop(regular);
        h.workspace.currentDesktop = other;
        h.flush();
        assert.equal(h.workspace.currentDesktop, other, "A late restore must not steal focus");
        assert.notEqual(first.desktops[0], other);
        assert.equal(first.desktops.length, 1);
        assert.equal(second.desktops[0], other);
        assert.equal(second.maximizeMode, 3);
        assert.equal(h.workspace.desktops.length, 2);
    });
}

test("a restore starting during another maximize does not release its panel lock", () => {
    const h = setup(700, false, { enablePanelVisibility: true });
    const first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    h.flush();
    second.setMaximize(true, true);
    const calls = h.panelCalls.length;
    first.setMaximize(false, false);
    assert.equal(h.locked, true);
    assert.equal(h.panelCalls.length, calls);
    h.flush();
    assert.equal(h.locked, false);
});

test("an earlier animation finishing cannot release a newer animation's panel lock", () => {
    const h = setup(700, false, { enablePanelVisibility: true });
    const first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    second.setMaximize(true, true);
    const calls = h.panelCalls.length;
    h.step();
    assert.equal(h.locked, true);
    assert.equal(h.panelCalls.length, calls);
    h.flush();
    assert.equal(h.locked, false);
});

test("concurrent restores cannot select each other's retiring desktops as replacements", () => {
    const h = setup();
    const first = h.addWindow("first"), second = h.addWindow("second"), third = h.addWindow("third");
    const regular = h.workspace.currentDesktop;
    first.setMaximize(true, true);
    h.flush();
    const firstDesktop = h.workspace.currentDesktop;
    second.setMaximize(true, true);
    h.flush();
    const secondDesktop = h.workspace.currentDesktop;
    third.setMaximize(true, true);
    h.flush();
    const active = h.workspace.currentDesktop;
    h.workspace.currentDesktop = firstDesktop;
    first.setMaximize(false, false);
    h.workspace.currentDesktop = secondDesktop;
    second.setMaximize(false, false);
    h.workspace.removeDesktop(regular);
    h.workspace.currentDesktop = active;
    h.flush();
    assert.equal(h.workspace.currentDesktop, active);
    assert.equal(first.desktops[0], second.desktops[0]);
    assert.notEqual(first.desktops[0], active);
    assert.equal(third.maximizeMode, 3);
    assert.equal(third.desktops[0], active);
    assert.equal(h.workspace.desktops.length, 2);
});

test("nested desktop creation during removal must not restore an unrelated app", () => {
    const h = setup(), first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    h.flush();
    first.maximizedAboutToChange.connect(mode => {
        if (mode === 0) second.setMaximize(true, true);
    });
    h.workspace.removeDesktop(h.workspace.currentDesktop);
    h.flush();
    assert.equal(first.maximizeMode, 0);
    assert.equal(second.maximizeMode, 3);
    assert.equal(h.workspace.desktops.length, 2);
    assert.equal(second.desktops[0], h.workspace.desktops[1]);
});

test("closing one animated window leaves the other window's panel lock intact", () => {
    const h = setup(700, false, { enablePanelVisibility: true });
    const first = h.addWindow("first"), second = h.addWindow("second");
    first.setMaximize(true, true);
    second.setMaximize(true, true);
    first.close();
    const calls = h.panelCalls.length;
    h.step();
    assert.equal(h.locked, true);
    assert.equal(h.panelCalls.length, calls);
    h.flush();
    assert.equal(h.locked, false);
});

for (const delay of [0, 700])
{
    test(`closing the active managed window with no regular desktop keeps its neighbor exclusive (${delay} ms)`, () => {
        const h = setup(delay), first = h.addWindow("first"), second = h.addWindow("second");
        const regular = h.workspace.currentDesktop;
        first.setMaximize(true, true);
        h.flush();
        const other = h.workspace.currentDesktop;
        second.setMaximize(true, true);
        h.flush();
        h.workspace.removeDesktop(regular);
        second.close();
        h.flush();
        assert.equal(first.maximizeMode, 3);
        assert.equal(first.desktops[0], other);
        assert.notEqual(h.workspace.currentDesktop, other);
        assert.equal(h.workspace.desktops.length, 2);
    });
}

for (const delay of [0, 700])
{
    for (const keepRegular of [false, true])
    {
        for (const activeRemoved of [false, true])
        {
            test(`batch removal preserves the active owner through nested desktop creation (${delay} ms, regular=${keepRegular}, activeRemoved=${activeRemoved})`, () => {
                const h = setup(delay, false, { enablePanelVisibility: true });
                const regular = h.workspace.currentDesktop;
                const survivor = h.addWindow("survivor");
                const first = h.addWindow("first"), last = h.addWindow("last");
                survivor.setMaximize(true, true);
                h.flush();
                const survivorDesktop = h.workspace.currentDesktop;
                first.setMaximize(true, true);
                h.flush();
                last.setMaximize(true, true);
                h.flush();
                if (!keepRegular) h.workspace.removeDesktop(regular);
                if (!activeRemoved) h.workspace.currentDesktop = survivorDesktop;
                let creationEvents = 0;
                const desktopIds = new Set(h.workspace.desktops.map(desktop => desktop.id));
                h.workspace.desktopsChanged.connect(() => {
                    for (const desktop of h.workspace.desktops) {
                        if (!desktopIds.has(desktop.id)) ++creationEvents;
                        desktopIds.add(desktop.id);
                    }
                });
                h.workspace.setDesktopCount(keepRegular ? 2 : 1);
                h.flush();
                assert.equal(first.maximizeMode, 0);
                assert.equal(last.maximizeMode, 0);
                assert.equal(first.desktops[0], last.desktops[0]);
                assert.notEqual(last.desktops[0], survivorDesktop);
                assert.equal(h.workspace.currentDesktop, activeRemoved ? last.desktops[0] : survivorDesktop);
                assert.equal(survivor.maximizeMode, 3);
                assert.equal(survivor.desktops[0], survivorDesktop);
                assert.equal(h.workspace.desktops.length, 2);
                assert.equal(h.locked, false);
                if (!keepRegular) assert.ok(creationEvents > 0, "The regular replacement is created reentrantly");
                last.captionChanged.emit();
                last.setMaximize(true, true);
                h.flush();
                last.close();
                h.flush();
                assert.equal(h.workspace.desktops.length, 2);
            });
        }
    }

    test(`known limitation: removing the last regular desktop evacuates ordinary windows onto a dedicated desktop (${delay} ms)`, () => {
        const h = setup(delay);
        const regular = h.workspace.currentDesktop;
        const ordinary = h.addWindow("ordinary"), owner = h.addWindow("owner");
        owner.setMaximize(true, true);
        h.flush();
        const dedicated = h.workspace.currentDesktop;
        h.workspace.currentDesktop = regular;
        h.workspace.removeDesktop(regular);
        h.flush();
        assert.equal(owner.maximizeMode, 3);
        assert.equal(ordinary.maximizeMode, 0);
        assert.equal(owner.desktops[0], dedicated);
        assert.equal(ordinary.desktops[0], dedicated);
        assert.equal(h.workspace.desktops.length, 1);
    });
}

test("animation timers stay referenced until they fire", () => {
    const h = setup(), w = h.addWindow("app");
    w.setMaximize(true, true);
    assert.equal(h.pendingTimers, 1, "An unreferenced QTimer may be garbage-collected before it fires");
    h.flush();
    assert.equal(h.pendingTimers, 0, "Fired timers must be released");
    w.setMaximize(false, false);
    assert.equal(h.pendingTimers, 1);
    h.flush();
    assert.equal(h.pendingTimers, 0);
});
