import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const day = (ms = Date.now()) => new Date(ms + 32400000).toISOString().slice(0, 10)

export function openStore(path) {
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS thoughts(
      id INTEGER PRIMARY KEY, original TEXT UNIQUE NOT NULL, translation TEXT NOT NULL,
      glossary TEXT NOT NULL, author TEXT, book_title TEXT, pid TEXT, page INTEGER,
      published_at TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS comments(
      id INTEGER PRIMARY KEY, thought_id INTEGER REFERENCES thoughts(id),
      content TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS by_thought ON comments(thought_id,id);`)
  const latest = 'SELECT id FROM thoughts ORDER BY published_at DESC LIMIT 1'
  return {
    save(t, date, force = false) {
      const conflict = force ? `DO UPDATE SET
        original=excluded.original, translation=excluded.translation,
        glossary=excluded.glossary, author=excluded.author,
        book_title=excluded.book_title, pid=excluded.pid, page=excluded.page` : 'DO NOTHING'
      return db.prepare(`INSERT INTO thoughts VALUES(NULL,?,?,?,?,?,?,?,?) ON CONFLICT(published_at) ${conflict}`)
        .run(t.original, t.translation, JSON.stringify(t.glossary), t.author, t.book_title, t.pid, t.page, date).changes
    },
    archive: () => db.prepare(`SELECT id,translation,book_title,published_at FROM thoughts WHERE id != (${latest}) ORDER BY published_at DESC`).all(),
    read(id) {
      const row = db.prepare(`SELECT * FROM thoughts WHERE id = coalesce(?,(${latest}))`).get(id ?? null)
      if (!row) return null
      row.glossary = JSON.parse(row.glossary)
      row.comments = db.prepare('SELECT id,content,created_at FROM comments WHERE thought_id=? ORDER BY id DESC').all(row.id)
      return row
    },
    comment(id, content) {
      if (!Number.isSafeInteger(id) || typeof content !== 'string' || !content.trim() || [...content].length > 500 || content.includes('\0')) return 400
      return db.prepare(`INSERT INTO comments(thought_id,content,created_at) SELECT ?,?,? WHERE ?=(${latest})`)
        .run(id, content.trim(), Date.now(), id).changes ? 201 : 409
    },
    close: () => db.close()
  }
}

export function connect(demo = false) {
  const dir = process.env.DATA_DIR || '.data'
  mkdirSync(dir, { recursive: true })
  const store = openStore(join(dir, demo ? 'demo.sqlite' : 'thoughts.sqlite'))
  if (demo && !store.read()) {
    const source = { pid: '1092365', book_title: '神理の手引', author: '神理教青年会本部（出版）', page: 10 }
    store.save({ ...source, original: '事に向はゞ朝日の如く勇めよかならず成効あらむ', translation: '何かに取り組むときは、朝日のように勇み立ちなさい。きっと成功するだろう。', glossary: [{ term: '勇めよ', meaning: '心を奮い立たせよ。' }] }, day(Date.now() - 86400000))
    store.save({ ...source, original: '世に六ケ敷事さらになし只一心に信仰せよ萬事心の儘なり、', translation: '世の中に難しいことは何もない。ただひたすらに信仰しなさい。すべては心のままだ。', glossary: [{ term: '六ケ敷', meaning: '「むずかしき」と読む。難しいという意味。' }, { term: '萬事', meaning: 'あらゆること。' }] }, day())
  }
  return store
}

