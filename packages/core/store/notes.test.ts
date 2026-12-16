import { assertEquals } from "@std/assert";
import { openDatabase } from "./db.ts";
import { noteStore } from "./notes.ts";

const store = () =>
    noteStore(openDatabase(":memory:"), { now: () => new Date("2026-12-16T13:05:00Z") });

Deno.test("add and get round-trip a note", () => {
    const notes = store();
    const note = notes.add("The wifi password is hunter2");

    assertEquals(note, {
        id: 1,
        text: "The wifi password is hunter2",
        created_at: "2026-12-16T13:05:00.000Z",
    });
    assertEquals(notes.get(1), note);
    assertEquals(notes.get(2), undefined);
});

Deno.test("search ranks better matches first", () => {
    const notes = store();
    notes.add("buy milk");
    notes.add("milk milk milk is good, milk");
    notes.add("call the dentist");

    const found = notes.search("milk", 5).map((note) => note.id);

    assertEquals(found, [2, 1]);
});

Deno.test("search matches any word", () => {
    const notes = store();
    notes.add("garage code is 4821");
    notes.add("dentist on Friday");

    assertEquals(notes.search("garage dentist", 5).length, 2);
});

Deno.test("punctuation and quotes in a query do not throw", () => {
    const notes = store();
    notes.add('say "hello" to Bob');

    for (
        const query of ['"', 'a"b', "AND OR NOT", "foo*", "(a", "col:x", "-x", "^y", "NEAR(a b)"]
    ) {
        notes.search(query, 5);
    }

    assertEquals(notes.search('"hello"', 5).length, 1);
});

Deno.test("an empty query falls back to the newest notes", () => {
    const notes = store();
    notes.add("first");
    notes.add("second");
    notes.add("third");

    assertEquals(notes.search("  ", 2).map((note) => note.text), ["third", "second"]);
    assertEquals(notes.recent(1).map((note) => note.text), ["third"]);
});

Deno.test("remove deletes the note and its search entry", () => {
    const notes = store();
    notes.add("remember the milk");

    assertEquals(notes.remove(1), true);
    assertEquals(notes.remove(1), false);
    assertEquals(notes.get(1), undefined);
    assertEquals(notes.search("milk", 5), []);
});
