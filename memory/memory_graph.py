#!/usr/bin/env python3
"""记忆图：HippoRAG 思路的落地版。建库/导入/抽边/检索。"""
import json, os, sqlite3, sys, re, time, urllib.request

def _dsh_home():
    return os.environ.get('DSH_HOME') or os.path.expanduser('~/.dsh')

# 路径均可通过环境变量覆盖；缺省挂在 DSH_HOME 下，源码不含绝对家目录。
DB = os.environ.get('WHALE_MEMORY_DB') or os.path.join(_dsh_home(), 'memory', 'memory.db')
MNRUN = os.environ.get('WHALE_MNRUN') or os.path.join(_dsh_home(), 'mnemon', 'runtime', 'memories.json')
API = os.environ.get('WHALE_LLM_API') or 'https://api.deepseek.com/chat/completions'
MODEL = os.environ.get('WHALE_LLM_MODEL') or 'deepseek-chat'

def conn():
    c = sqlite3.connect(DB)
    c.row_factory = sqlite3.Row
    return c

SCHEMA = """
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY,
  content TEXT NOT NULL,
  kind TEXT DEFAULT 'other',
  importance TEXT DEFAULT 'normal',
  created_at TEXT,
  source TEXT,
  privacy INTEGER DEFAULT 0,
  retired INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  superseded_by INTEGER,
  hits_retrieved INTEGER DEFAULT 0,
  hits_injected INTEGER DEFAULT 0,
  hits_used INTEGER DEFAULT 0,
  weight REAL DEFAULT 1.0
);
CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  kind TEXT DEFAULT 'thing',
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS aliases (
  alias TEXT PRIMARY KEY,
  entity_id INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY,
  src_kind TEXT NOT NULL,
  src_id INTEGER NOT NULL,
  relation TEXT NOT NULL,
  dst_kind TEXT NOT NULL,
  dst_id INTEGER NOT NULL,
  confidence REAL DEFAULT 0.5,
  source_memory INTEGER,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_kind, src_id);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_kind, dst_id);
CREATE INDEX IF NOT EXISTS idx_aliases_entity ON aliases(entity_id);
CREATE TABLE IF NOT EXISTS memory_mentions (
  id INTEGER PRIMARY KEY,
  memory_id INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  message_seq INTEGER NOT NULL,
  user_id TEXT,
  match_type TEXT,
  score REAL,
  created_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mention_uniq
  ON memory_mentions(memory_id, chat_id, message_seq);
"""

def init():
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    c = conn()
    c.executescript(SCHEMA)
    ensure_columns(c)
    from privacy_guard import install
    install(c)
    # 概念锚：给抽象问法预留一些稳定入口，避免只靠“幻”一个大实体乱漂。
    for name in ['记性', '工作', '口味', '规矩', '习惯', '状态', '评价', '喜好', '身份', '边界', '媒体']:
        c.execute("INSERT OR IGNORE INTO entities(name,kind,created_at) VALUES(?,?,datetime('now'))", (name, 'concept'))
    try:
        c.execute('ALTER TABLE memories ADD COLUMN hits_injected INTEGER DEFAULT 0')
    except Exception:
        pass
    c.commit()
    print('库建好了:', DB)

def classify(content):
    if re.search(r'口味|喜欢吃|讨厌|偏好|爱看|爱玩|嫌', content): return 'preference'
    if re.search(r'坑|踩过|报错|失败|坏了|坏掉|教训', content): return 'pitfall'
    if re.search(r'要求|必须|先问|不许|禁止|规矩|约定|报备', content) or re.search(r'别(?!人|的|处)', content): return 'rule'
    return 'fact'

# 预筛：纯水/表情/刷屏/系统杂讯/技术粘贴/人格卡片段 → 直接丢，不过小模型
def is_noise(text):
    t = (text or '').strip()
    if not t or len(t) < 2:
        return True
    # 纯符号/表情/单字敷衍
    if re.fullmatch(r'[\W_]+', t):
        return True
    if re.fullmatch(r'[@引用]?[\W_]*', t):
        return True
    if re.fullmatch(r'(早|晚安|早安|午安|好梦|打卡|冒泡|在呢|来了|嗯|哦|啊|哈|切|略|行吧)+', t):
        return True
    # 纯水：666/233/哈哈哈/草/问号刷屏
    if re.fullmatch(r'(6{3,}|2{3,}3?|哈{2,}|草+|啊这|？+|\?+|\.{3,}|~+)', t):
        return True
    # 技术粘贴：github/token/目录列表/webServer 枚举
    if re.search(r'personal access token|fine-grained|Skip to content|webServer|web-ui-|github\.com|README\.md', t, re.I):
        return True
    # 人格卡 / 提示词 / 系统注入片段
    if re.search(r'你是鲸栈|人格卡|你不是AI|别端着|系统提示|提示词', t):
        return True
    # 纯英文技术长串（目录名/路径枚举，几乎无中文信息量）
    if len(t) > 120 and not re.search(r'[一-鿿]', t):
        return True
    return False

def is_private(content, target):
    return 1 if ('绝对保密' in content or '保密' in content) else 0

def import_runtime():
    if not os.path.isfile(MNRUN):
        print('跳过 runtime 导入（未发现旧库:', MNRUN, '）')
        return
    with open(MNRUN, 'r', encoding='utf-8') as f:
        d = json.load(f)
    c = conn()
    n = 0
    for e in d.get('entries', []):
        content = (e.get('content') or '').strip()
        if not content: continue
        cur = c.execute('SELECT id FROM memories WHERE content=?', (content,))
        if cur.fetchone(): continue
        c.execute('INSERT INTO memories(content,kind,importance,created_at,source,privacy) VALUES(?,?,?,?,?,?)',
                  (content, classify(content), e.get('importance') or 'normal', e.get('created_at'), 'runtime', is_private(content, e.get('target'))))
        n += 1
    c.commit()
    print('导入 runtime:', n, '条')
    print('总数:', c.execute('SELECT count(*) FROM memories').fetchone()[0])

def stats():
    c = conn()
    print('memories:', c.execute('SELECT count(*) FROM memories').fetchone()[0])
    print('entities:', c.execute('SELECT count(*) FROM entities').fetchone()[0])
    print('edges:', c.execute('SELECT count(*) FROM edges').fetchone()[0])
    print('privacy:', c.execute('SELECT count(*) FROM memories WHERE privacy=1').fetchone()[0])
    for r in c.execute('SELECT kind, count(*) n FROM memories GROUP BY kind ORDER BY n DESC'):
        print(' ', r['kind'], r['n'])


KEY_NAMES = ('WHALE_LLM_KEY', 'DEEPSEEK_API_KEY', 'A6API_KEY')

def api_key():
    for k in KEY_NAMES:
        v = os.environ.get(k)
        if v:
            return v.strip()
    env_file = os.environ.get('WHALE_DSH_ENV', '')
    if not env_file:
        dsh_home = os.environ.get('DSH_HOME', '')
        if dsh_home:
            env_file = os.path.join(dsh_home, 'dsh.env')
    if env_file:
        try:
            for line in open(env_file, encoding='utf-8'):
                line = line.strip()
                if '=' not in line:
                    continue
                name, value = line.split('=', 1)
                if name.strip() in KEY_NAMES:
                    return value.strip().strip('"\'')
        except Exception:
            pass
    return ''

EXTRACT_SYS = """你是记忆图抽取器。输入是一批带 id 的事件记忆，请把其中的关键人物、群聊/系统对象、核心梗或事件概念拆成实体和三元组，供图检索使用。

只输出一个 JSON 对象，不要任何解释，格式：
{
  "entities": [{"name": "规范名", "aliases": ["别名1"], "kind": "person|group|event|system|path|concept|thing"}],
  "triples": [{"head": "规范名", "relation": "关系", "tail": "规范名", "confidence": 0.9, "memoryId": 12}]
}

规则：
1. 实体名用最常用的单一写法（群友优先用常用昵称，别称放进 aliases），不要把同一个东西拆成两个实体。
2. 每条记忆抽 1 到 5 个三元组，relation 用 2 到 6 个字的简洁动词短语（如「吐槽了」「翻车于」「约定」「要求」「属于」「发生在」）。
3. head 和 tail 必须是 entities 里出现过的规范名。
4. 只抽记忆里明确写了的事实或事件，不脑补、不推断。
5. confidence 是 0 到 1 的实数，信息明确给高分。
6. memoryId 必须等于这条记忆的 id。
7. 对规则、偏好、口头约定这类抽象记忆，把规矩或约定本身抽象成一个概念实体（例如「回复语言习惯」「夸人方式」「重启报备」），用「OWNER 要求 某某」或「某某 属于 OWNER的规矩」连上；实在抽不出实体时，把整条事件压缩成一句短语当实体。"""

def call_api(messages, timeout=120):
    key = api_key()
    if not key:
        raise RuntimeError('没有可用的 LLM key（WHALE_LLM_KEY / DEEPSEEK_API_KEY / A6API_KEY）')
    body = json.dumps({
        'model': MODEL,
        'messages': messages,
        'temperature': 0.1,
        'response_format': {'type': 'json_object'},
        'max_tokens': 4000,
    }).encode()
    req = urllib.request.Request(API, data=body, headers={
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
    })
    ticket = None
    if os.environ.get('WHALE_BUDGET_DB'):
        from tools import model_budget
        ticket = model_budget.reserve(MODEL, 'graph', len(body)+96, 4000)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.loads(r.read().decode())
    if ticket:
        model_budget.settle(ticket, data.get('usage'))
    return json.loads(data['choices'][0]['message']['content'])

def upsert_entity(c, name, kind, aliases):
    name = (name or '').strip()
    if not name: return None
    row = c.execute('SELECT id FROM entities WHERE name=?', (name,)).fetchone()
    if row:
        eid = row['id']
        for kind2 in (kind,):
            pass
        return eid
    c.execute('INSERT INTO entities(name,kind,created_at) VALUES(?,?,datetime(\'now\'))', (name, kind or 'thing'))
    eid = c.execute('SELECT last_insert_rowid()').fetchone()[0]
    for a in (aliases or []):
        a = str(a).strip()
        if a and a != name:
            c.execute('INSERT OR IGNORE INTO aliases(alias,entity_id) VALUES(?,?)', (a, eid))
    return eid

def _legacy_rows(c, rows):
    if not c.execute("SELECT 1 FROM sqlite_master WHERE name='whale_scoped'").fetchone():
        return rows
    scoped = {r[0] for r in c.execute('SELECT legacy FROM whale_scoped')}
    return [r for r in rows if r['id'] not in scoped]


def extract(limit=None, batch=20):
    c = conn()
    rows = c.execute('''SELECT id, content FROM memories m WHERE retired=0 AND privacy=0
        AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.source_memory = m.id) ORDER BY id''').fetchall()
    rows = _legacy_rows(c, rows)
    if limit: rows = rows[:limit]
    total_e = total_t = 0
    for i in range(0, len(rows), batch):
        chunk = rows[i:i+batch]
        lines = ['记忆（id=内容）：']
        for r in chunk:
            lines.append(f'[{r["id"]}] {r["content"]}')
        user = '\n'.join(lines)
        print(f'--- 批次 {i//batch+1}: {len(chunk)} 条 ---', flush=True)
        try:
            out = call_api([
                {'role': 'system', 'content': EXTRACT_SYS},
                {'role': 'user', 'content': user},
            ])
        except Exception as e:
            print('  调用失败:', e); continue
        ents = out.get('entities') or []
        trip = out.get('triples') or []
        ids = set(r['id'] for r in chunk)
        emap = {}
        for e in ents:
            eid = upsert_entity(c, e.get('name'), e.get('kind'), e.get('aliases'))
            if eid: emap[e.get('name')] = eid
        ok = 0
        for t in trip:
            mid = t.get('memoryId')
            if mid not in ids: continue
            h = emap.get(t.get('head')); d = emap.get(t.get('tail'))
            if not h or not d: continue
            c.execute('INSERT INTO edges(src_kind,src_id,relation,dst_kind,dst_id,confidence,source_memory,created_at) VALUES(?,?,?,?,?,?,?,datetime(\'now\'))',
                      ('entity', h, str(t.get('relation') or '关联'), 'entity', d, float(t.get('confidence') or 0.5), mid))
            c.execute('INSERT INTO edges(src_kind,src_id,relation,dst_kind,dst_id,confidence,source_memory,created_at) VALUES(?,?,?,?,?,?,?,datetime(\'now\'))',
                      ('memory', mid, 'about', 'entity', h, 1.0, mid))
            c.execute('INSERT INTO edges(src_kind,src_id,relation,dst_kind,dst_id,confidence,source_memory,created_at) VALUES(?,?,?,?,?,?,?,datetime(\'now\'))',
                      ('memory', mid, 'about', 'entity', d, 1.0, mid))
            ok += 1
        c.commit()
        total_e += len(ents); total_t += ok
        print(f'  实体 {len(ents)} 个，三元组 {ok} 条', flush=True)
        time.sleep(0.5)
    print(f'完成：实体 {total_e}，三元组 {total_t}')

def link_query(query):
    """Local topic anchors only. Person identity requires trusted account metadata."""
    text = query.strip().casefold()
    if not text:
        return []
    rows = conn().execute("""
        SELECT e.name, a.alias FROM entities e
        LEFT JOIN aliases a ON a.entity_id=e.id
        WHERE e.kind != 'person' ORDER BY e.id
    """)
    scores = {}
    for name, alias in rows:
        for term in (name, alias):
            word = (term or '').strip().casefold()
            if len(word) < 2 or word in STOP2 or word not in text:
                continue
            if word.isascii() and not re.search(r'(?<![a-z0-9])' + re.escape(word) + r'(?![a-z0-9])', text):
                continue
            scores[name] = max(scores.get(name, 0), len(word))
    return sorted(scores, key=scores.get, reverse=True)[:3]


STOP2 = set('什么 怎么 哪里 哪个 在哪 多少 是否 我们 你们 他们 这个 那个 这些 那些 一下 可以 需要 有没 时候 之前 以后 现在 然后 还是 喜欢 讨厌 偏好 要求 文件 界面 方式 模型'.split())
ASCII_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._+-]{1,}')
CJK_RE = re.compile(r'[\u4e00-\u9fff]{2,}')

ABSTRACT_TOPICS = [
    ('记性', {'记性', '记忆', '忘', '忘记', '记得', '记不住'}),
    ('工作', {'工作', '上班', '班', '岗位', '产线', '调度', '生产'}),
    ('口味', {'口味', '喜欢', '讨厌', '爱看', '爱玩', '偏好', '二次元', 'minecraft'}),
    ('规矩', {'规矩', '规则', '必须', '要求', '限制', '禁止', '红线'}),
    ('习惯', {'习惯', '一般', '常常', '总是', '平时', '通常'}),
    ('状态', {'状态', '现在', '当前', '进度', '怎么样', '如何', '好不好'}),
    ('评价', {'评价', '怎么样', '如何', '好不好', '厉不厉害', '稳不稳'}),
    ('喜好', {'喜欢', '不喜欢', '偏好', '讨厌', '爱看', '爱玩'}),
    ('身份', {'我是谁', '幻是谁', '身份', '叫什么'}),
    ('边界', {'边界', '红线', '禁止', '不许', '不能', '别'}),
    ('媒体', {'图片', '视频', '语音', '表情包', 'sticker', '看图'}),
    ('现实生活', {'现实生活', '工作', '上岗', '住哪', '住在', '地址', '公司', '岗位', '工资', '面试', '通勤'}),
    ('群', {'群', '群里', '群聊', '群消息', '群主', '管理员', '成员', '复读'}),
    ('群规矩', {'@触发', '唤醒', '复读', '命令字符', '群规', '群里要求', '群里有什么', '群里有啥'}),
    ('梗', {'梗', '梗图', '词库', '词条', 'meme', 'chime'}),
    ('句式梗', {'句式', '句式梗', '来！', '来!'}),
]
SECRET_TOPICS = set()  # 2026-11-25：不再按概念标签整条屏蔽，改为写入记忆时标注 privacy=1

RECALL_FALLBACK_POLICY = ['concept', 'entity', 'memory']  # 概念簇 → 实体图 → 记忆内容

# 时间衰减：按「最后一次被想起」算，用进废退；规矩类掉得慢，且都有下限。
DECAY_HALF_LIFE_DAYS = 90.0
DECAY_FLOOR = {'rule': 0.7, 'pitfall': 0.7, 'ephemeral': 0.12}
DECAY_FLOOR_DEFAULT = 0.35

# 短期池压制：种子阶段 ×0.35，最终排序 ×0.5；过期后物理删除。
EPHEMERAL_SEED_W = 0.35
EPHEMERAL_RECALL_W = 0.5
# 物理删除前是否落 JSONL 归档（默认落，设 0 关闭）。
EPHEMERAL_ARCHIVE = os.environ.get('WHALE_EPHEMERAL_ARCHIVE', '1') != '0'

EXTRA_COLUMNS = (
    ('last_recalled_at', 'TEXT'),
    ('context', 'TEXT'),
    ('is_active', 'INTEGER DEFAULT 1'),
    ('superseded_by', 'INTEGER'),
    ('origin_seq', 'INTEGER'),
    ('origin_chat', 'TEXT'),
)

def ensure_columns(c):
    """老库补列：新装库由 SCHEMA 建好，历史库在这里平滑迁移。"""
    cols = {r[1] for r in c.execute('PRAGMA table_info(memories)')}
    for name, ddl in EXTRA_COLUMNS:
        if name not in cols:
            c.execute(f'ALTER TABLE memories ADD COLUMN {name} {ddl}')
    c.commit()

# 兼容旧调用名（starmap-export 等仍会 import）。
ensure_decay_column = ensure_columns

def _parse_ts(v):
    if not v:
        return None
    try:
        return time.mktime(time.strptime(v[:19], '%Y-%m-%dT%H:%M:%S'))
    except Exception:
        try:
            return time.mktime(time.strptime(v[:19], '%Y-%m-%d %H:%M:%S'))
        except Exception:
            return None

def decay_factor(kind, last_ts, created_ts):
    ref = _parse_ts(last_ts) or _parse_ts(created_ts) or time.time()
    days = max(0.0, (time.time() - ref) / 86400.0)
    f = 1.0 / (1.0 + days / DECAY_HALF_LIFE_DAYS)
    floor = DECAY_FLOOR.get(kind or '', DECAY_FLOOR_DEFAULT)
    return max(floor, min(1.0, f))
ABSTRACT_CANON = {'记忆':'记性','喜欢':'口味','偏好':'口味','讨厌':'口味','爱看':'口味','爱玩':'口味','状态':'状态','怎么样':'状态','如何':'状态','好不好':'评价'}

def detect_abstract_topics(query):
    q = (query or '').lower()
    hit = []
    for topic, kws in ABSTRACT_TOPICS:
        if any(kw in q for kw in kws):
            hit.append(topic)
    # 组合提升：「群里」+「规矩/要求/边界」这种分开写的说法，归到更具体的「群规矩」。
    if '群' in hit and ('规矩' in hit or '边界' in hit):
        if '群规矩' not in hit:
            hit.append('群规矩')
    return hit

def is_secret_topic(topic):
    return topic in SECRET_TOPICS


def query_terms(text):
    terms = []
    # 英文/数字词先整词保留，避免 Minecraft 被拆成 Mi/in/ne 一堆噪声。
    for m in ASCII_RE.finditer(text):
        t = m.group(0)
        if len(t) >= 3:
            terms.append(t)
    # 中文连续片段内部再取二字片段，跳过泛化停用词。
    for block in CJK_RE.findall(text):
        if len(block) == 2:
            if block not in STOP2: terms.append(block)
        else:
            for i in range(len(block) - 1):
                g = block[i:i+2]
                if g in STOP2 or not g.strip(): continue
                terms.append(g)
    return terms

def bigrams(text):
    # 兼容旧调用名；现在实际返回“查询词/中文二字片段”。
    return query_terms(text)

def match_nodes(c, names, query='', scope='group'):
    seeds = {}
    ents = c.execute('SELECT id, name FROM entities').fetchall()
    aliases = {r['alias']: r['entity_id'] for r in c.execute('SELECT alias, entity_id FROM aliases')}
    for name in names:
        n = name.lower()
        hit = aliases.get(name)
        if hit: seeds[('entity', hit)] = seeds.get(('entity', hit), 0) + 1.0; continue
        for e in ents:
            en = e['name'].lower()
            if en == n: seeds[('entity', e['id'])] = seeds.get(('entity', e['id']), 0) + 1.0; break
        else:
            for e in ents:
                en = e['name'].lower()
                if n in en or (len(en) >= 2 and en in n):
                    seeds[('entity', e['id'])] = seeds.get(('entity', e['id']), 0) + 0.6
    # passage 词项兜底：只在命中不少于 2 个词项，或命中了一个强词项时给分。
    # 这是 HippoRAG 里的 passage 相关性种子，不让“喜欢/要求/界面”这种泛词把图带偏。
    # 短期池额外 ×0.35：平时不抢位，只有相关性足够强时才浮上来。
    from privacy_guard import visible
    grams = set(query_terms(query))
    if grams:
        strong = {g.lower() for g in grams if len(g) >= 3 or re.search(r'[A-Za-z0-9]', g)}
        for m in c.execute('SELECT id, content, kind FROM memories m WHERE retired=0 AND is_active=1 AND ' + visible(scope)):
            content_l = m['content'].lower()
            hits = sum(1 for g in grams if g.lower() in content_l)
            strong_hits = sum(1 for g in strong if g in content_l)
            if hits >= 2 or strong_hits >= 1:
                score = 0.18 * hits + 0.32 * strong_hits
                if m['kind'] == 'ephemeral':
                    score *= EPHEMERAL_SEED_W
                seeds[('memory', m['id'])] = seeds.get(('memory', m['id']), 0) + min(1.1, score)
    # 手势句式「XX来！✋😡🤚」：这几个表情一起出现就是那个梗，直接把对应规矩顶上来。
    if re.search(r'✋\s*😡\s*🤚', query):
        for m in c.execute("SELECT id FROM memories WHERE retired=0 AND privacy=0 AND content LIKE '%✋😡🤚%'"):
            seeds[('memory', m['id'])] = seeds.get(('memory', m['id']), 0) + 2.2
    # 时间指向：问「之前/以前」时，给含前公司/以前的记忆加权
    if re.search(r'之前|以前|原来|过去', query):
        for m in c.execute("SELECT id, content FROM memories WHERE retired=0 AND privacy=0"):
            if re.search(r'之前|以前|原来|前公司|过去', m['content']):
                seeds[('memory', m['id'])] = seeds.get(('memory', m['id']), 0) + 0.35
    # 偏好类问题：只给和查询词项也有交集的偏好记忆加权，不再全量 preference 撒种。
    if re.search(r'喜欢|讨厌|偏好|口味', query):
        terms = set(query_terms(query)) - {'喜欢', '讨厌', '偏好', '口味'}
        for m in c.execute("SELECT id, content FROM memories WHERE retired=0 AND (kind='preference' OR content LIKE '%口味%' OR content LIKE '%讨厌%')"):
            content_l = m['content'].lower()
            overlap = sum(1 for t in terms if t.lower() in content_l)
            if overlap:
                seeds[('memory', m['id'])] = seeds.get(('memory', m['id']), 0) + min(0.7, 0.35 * overlap)
    return seeds

def redact_secret_text(text):
    # 只做对外遮掩，不动库里原文。
    if not text:
        return text
    for kw in ['身份', '边界', '媒体']:
        text = text.replace(kw, '保密')
    return text

def recall(query, topk=8, alpha=0.85, iters=25, quiet=False, touch=True, scope='group', before=None, after=None):
    c = conn()
    ensure_decay_column(c)
    names = link_query(query)
    seeds = match_nodes(c, names, query, scope=scope)
    topics = detect_abstract_topics(query)
    if topics:
        # 抽象问法只保留一个最像样的概念锚；同名命中时取更具体的（名字更长），
        # 这样「群里有什么规矩」会先落到「群规矩」而不是泛泛的「规矩」。
        topic = max(topics, key=len)
        row = c.execute('SELECT id FROM entities WHERE name=?', (topic,)).fetchone()
        if row:
            seeds = {k: v * 0.5 for k, v in seeds.items() if k[0] != 'entity' or c.execute('SELECT kind FROM entities WHERE id=?', (k[1],)).fetchone()['kind'] == 'concept'}
            seeds[('entity', row['id'])] = seeds.get(('entity', row['id']), 0) + 1.8
    if not seeds:
        if not quiet: print('种子：没匹配到实体', f'（抽到 {names}）')
        return []
    labels = []
    for kind, sid in seeds:
        if kind == 'entity':
            row = c.execute('SELECT name FROM entities WHERE id=?', (sid,)).fetchone()
            labels.append(row['name'] if row else f'#{sid}')
        else:
            labels.append(f'记忆#{sid}')
    if not quiet: print('种子：', labels)
    # 建图（无向）
    adj = {}
    for e in c.execute('SELECT * FROM edges'):
        a = (e['src_kind'], e['src_id']); b = (e['dst_kind'], e['dst_id'])
        if e['src_kind'] == 'memory' or e['dst_kind'] == 'memory':
            w = 0.25
        else:
            w = float(e['confidence'] or 0.5)
        adj.setdefault(a, {}); adj.setdefault(b, {})
        adj[a][b] = max(adj[a].get(b, 0), w)
        adj[b][a] = max(adj[b].get(a, 0), w)
    # 无边的记忆（短期 ephemeral / 没抽到实体的）也进图当孤立节点，
    # 这样 match_nodes 的词法种子能直接命中它，PPR 不至于全 0。
    for r in c.execute('SELECT id FROM memories WHERE is_active=1'):
        adj.setdefault(('memory', r['id']), {})
    nodes = list(adj.keys())
    if not nodes: print('图是空的'); return []
    s = {n: 0.0 for n in nodes}
    deg = {n: len(nbrs) for n, nbrs in adj.items()}
    adj_w = {}
    for key, w in seeds.items():
        if key in s:
            adj_w[key] = w / max(1.0, deg.get(key, 1) ** 0.5)
    total = sum(adj_w.values()) or 1.0
    for key, w in adj_w.items():
        s[key] = w / total
    p = dict(s)
    for _ in range(iters):
        np = {n: (1 - alpha) * s[n] for n in nodes}
        for n, nbrs in adj.items():
            if not nbrs: continue
            deg = sum(nbrs.values())
            for m, w in nbrs.items():
                np[m] += alpha * p[n] * w / deg
        p = np
    dead = {r['id'] for r in c.execute('SELECT id FROM memories WHERE is_active=0 OR retired=1')}
    # Group-scoped evidence is read through the authenticated memory tools only.
    if c.execute("SELECT 1 FROM sqlite_master WHERE name='whale_scoped'").fetchone():
        dead.update(r[0] for r in c.execute('SELECT legacy FROM whale_scoped'))
    from privacy_guard import visible
    dead.update(r[0] for r in c.execute('SELECT id FROM memories m WHERE NOT '+visible(scope)))
    long_only = os.environ.get('WHALE_RECALL_LONG_ONLY', '0') == '1'
    if long_only:
        # 自动注入跳过未提炼的日常水话（ephemeral），仅在主人私聊/B站保留 B站私信原文
        allow_bili_dm = scope in ('bili:owner',) or scope.startswith('private:')
        for r in c.execute("SELECT id, source FROM memories WHERE kind='ephemeral'"):
            if allow_bili_dm and (r['source'] or '').lower().startswith('bili:dm'):
                continue
            dead.add(r['id'])
    meta = {r['id']: (r['kind'], r['last_recalled_at'], r['created_at'], r['weight'])
            for r in c.execute('SELECT id, kind, last_recalled_at, created_at, weight FROM memories')}
    min_ppr = float(os.environ.get('WHALE_RECALL_MIN_PPR', '0.008')) if long_only else 1e-9
    min_lex = float(os.environ.get('WHALE_RECALL_MIN_LEX', '0.15')) if long_only else 0.0
    mems = []
    for n, sc in p.items():
        if n[0] != 'memory' or n[1] in dead:
            continue
        kind, last_ts, created_ts, db_w = meta.get(n[1], (None, None, None, 1.0))
        if before and created_ts and str(created_ts) >= str(before):
            continue
        if after and created_ts and str(created_ts) <= str(after):
            continue
        w_factor = max(0.0, float(1.0 if db_w is None else db_w))
        weight = (EPHEMERAL_RECALL_W if kind == 'ephemeral' else 1.0) * w_factor
        final_sc = sc * decay_factor(kind, last_ts, created_ts) * weight
        if final_sc >= min_ppr:
            mems.append((final_sc, n))
    mems.sort(reverse=True)
    # 2026-11-21：PPR 没落到任何一条记忆上时（比如问句里只有一个没连边的词），
    # 原来的输出是一堆 0 分条目，调用方按最低分过滤后等于「召回失效」。
    # 这里退回文本相似度兜底，真找不到才返回空。
    if not mems:
        rows = [r for r in c.execute('SELECT id, content, created_at, kind, weight FROM memories WHERE is_active=1 AND retired=0').fetchall() if r['id'] not in dead]
        if before:
            rows = [r for r in rows if not r['created_at'] or str(r['created_at']) < str(before)]
        if after:
            rows = [r for r in rows if not r['created_at'] or str(r['created_at']) > str(after)]
        lex = [(
            _sim(query, r['content']) * 0.9
            * (EPHEMERAL_RECALL_W if r['kind'] == 'ephemeral' else 1.0)
            * max(0.0, float(1.0 if r['weight'] is None else r['weight'])),
            ('memory', r['id'])
        ) for r in rows]
        lex = [x for x in lex if x[0] > min_lex]
        lex.sort(reverse=True)
        mems = lex[:topk]
    if not quiet: print(f'— 前 {topk} 条 —')
    for sc, (kind, mid) in mems[:topk]:
        tgt = [r['name'] for r in c.execute("""SELECT n.name FROM edges e JOIN entities n ON n.id=e.dst_id
            WHERE e.source_memory=? AND e.src_kind='memory' LIMIT 4""", (mid,))]
        row = c.execute('SELECT content FROM memories WHERE id=?', (mid,)).fetchone()
        txt = (row['content'] if row else '')[:90].replace('\n', ' ')
        if not quiet: print(f'  {sc:.4f}  [{mid}] {txt}…  ~ {",".join(tgt)}')
    if touch and mems:
        ts_now = time.strftime('%Y-%m-%dT%H:%M:%S')
        # 检索热度仅用于统计。晋升由 track_mentions 对真实提起去重后触发。
        for _sc, (_kind, mid) in mems[:topk]:
            c.execute('UPDATE memories SET last_recalled_at=?, hits_retrieved=hits_retrieved+1 WHERE id=?', (ts_now, mid))
        c.commit()
    return mems[:topk]

def run_eval(path='eval_set.json', k=5):
    import json as _json
    cases = _json.load(open(path, encoding='utf-8'))
    hits = 0; mrr = 0.0; details = []
    for i, case in enumerate(cases, 1):
        q = case['q']; expect = set(case['expect'])
        res = recall(q, topk=10, quiet=True, touch=False) or []
        ids = [mid for _, (kind, mid) in res]
        rank = next((j+1 for j, x in enumerate(ids) if x in expect), None)
        if rank and rank <= k: hits += 1
        if rank: mrr += 1.0 / rank
        mark = f'#{rank}' if rank else '×'
        details.append((mark, q, ids[:5], sorted(expect)))
    for mark, q, got, expect in details:
        print(f'  {mark:3s} {q}  → {got}  期望 {expect}')
    n = len(cases)
    print(f'\nHit@{k}: {hits}/{n} = {hits/n:.0%}   MRR: {mrr/n:.3f}')

INBOX = os.environ.get('WHALE_MEMORY_INBOX') or os.path.join(_dsh_home(), 'memory', 'inbox.jsonl')
SIGNALS = re.compile(r'以后|下次|记住|别|喜欢|讨厌|叫|名字|是|在|用|放|存|走|改成|换成|坑|报错|坏了|修|配置|端口|路径|规则|要求|必须|坚持|习惯|口味|有意思|好笑|离谱|居然|原来|梗|段子|头一回|第一次|笑死|绝了|冷知识|听说|看到|发现|好玩|神奇|刷到|小知识|惊了')
PRIVATE_RE = re.compile(r'绝对保密|不许对任何人说起|cos|私钥|SECRET|TOKEN|API[_ -]?KEY|密码|身份证|手机号')
TOOLISH_RE = re.compile(r'<system-reminder>|MNEMON RUNTIME MEMORY SNAPSHOT|Current runtime context|本轮运行失败|处理失败|故障参考号|\[model changed:|^/\w+|^\s*\[合并转发|^\s*```|检索钩子接好了|要重启才上身|当前模型：')
QUESTION_RE = re.compile(r'[?？]|吗$|吧$|^(怎么|为什么|为啥|啥|什么|哪个|能不能|可以不|是不是|是否|要不要|如何|现在什么|还缺什么)|如果.*(怎么|能不能|可以|是否)|是不是|能不能|要不要|可不可以|为什么|怎么办|行不行|对不对|怎么修|怎么弄|怎么改')
OPERATION_RE = re.compile(r'^(继续|先|现在|直接|重启|删|删除|改|查|看|跑|测|挂|清理|切|发|帮我|把|给我|去)|^(\d+[.、])?.*(删掉|删除|重启|清理|改一下|查一下|测试|切换)|你看看|看一下|给我列|帮我|查一下|列一下|那就行|可以，|行，|好的')

def _sim(a, b):
    ga = set(a[i:i+2] for i in range(len(a)-1))
    gb = set(b[i:i+2] for i in range(len(b)-1))
    if not ga or not gb: return 0.0
    return len(ga & gb) / len(ga | gb)

def capture(text, source='manual', meta=None):
    text = ' '.join((text or '').split()).strip()
    if len(text) < 4:
        return 'skip: 太短'
    if TOOLISH_RE.search(text):
        return 'skip: 工具/系统文本'
    if PRIVATE_RE.search(text):
        return 'skip: 涉密'
    # 纯疑问句（没有信号词、没有表态）挡掉；如果包含好笑/梗/离谱等信号词，哪怕带问号也进候选
    has_signal = bool(SIGNALS.search(text))
    if QUESTION_RE.search(text) and not has_signal:
        return 'skip: 纯问句'
    if OPERATION_RE.search(text) and not re.search(r'以后|下次|记住|必须|要求|规则|习惯|喜欢|讨厌|口味|有意思|好笑|离谱|冷知识', text):
        return 'skip: 操作指令'
    if not has_signal and len(text) < 10:
        return 'skip: 没有信号词且过短'
    # 进度汇报、复述当前状态这类句子，只是工作记录，不当记忆。
    if re.search(r'(进度|状态|现在什么|当前|还差|已完成|落实|继续|算了|不管了)', text):
        return 'skip: 进度汇报'
    c = conn()
    # 去重：和已有记忆、inbox 里都比一遍
    pool = [r[0] for r in c.execute('SELECT content FROM memories')]
    if os.path.exists(INBOX):
        for line in open(INBOX, encoding='utf-8'):
            try: pool.append(json.loads(line)['text'])
            except Exception: pass
    for old in pool:
        if _sim(text, old) > 0.82:
            return 'skip: 重复'
    rec = {'at': time.strftime('%Y-%m-%dT%H:%M:%S'), 'source': source, 'text': text}
    if meta:
        rec['meta'] = meta
    with open(INBOX, 'a', encoding='utf-8') as f:
        f.write(json.dumps(rec, ensure_ascii=False) + '\n')
    return 'queued'

MENTION_SIM = 0.55
EPHEMERAL_DAYS = 3

def _meta_of(item):
    m = (item or {}).get('meta') or {}
    chat_id = str(m.get('chatId') or m.get('chat_id') or '')
    user_id = str(m.get('userId') or m.get('user_id') or '')
    nick = str(m.get('nick') or '')
    try:
        seq = int(m.get('seq') or 0)
    except Exception:
        seq = 0
    label = ''
    if chat_id:
        peer = f'{nick}({user_id})' if nick or user_id else ''
        label = f'{chat_id} {peer}'.strip()
    return {'chat_id': chat_id, 'user_id': user_id, 'nick': nick, 'seq': seq, 'label': label}

def track_mentions(text, meta=None):
    """真实提起计数：后续消息再次提到某条 ephemeral 才计数，与 hits_retrieved（系统注入）分开。
    命中文本 bigram ≥0.55 或该记忆的 about 实体名，满 2 次晋升 note。"""
    text = ' '.join((text or '').split()).strip()
    if len(text) < 4 or TOOLISH_RE.search(text) or PRIVATE_RE.search(text):
        return 0
    m = _meta_of({'meta': meta})
    seq, chat_id, user_id = m['seq'], m['chat_id'], m['user_id']
    c = conn()
    cutoff = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(time.time() - EPHEMERAL_DAYS * 86400.0))
    rows = c.execute("""SELECT id, content, origin_seq FROM memories
        WHERE kind='ephemeral' AND is_active=1 AND retired=0 AND created_at >= ?""", (cutoff,)).fetchall()
    n = 0
    for r in _legacy_rows(c, rows):
        if seq and r['origin_seq'] and seq <= int(r['origin_seq']):
            continue  # 自己那条消息不算
        match_type, score = None, 0.0
        s = _sim(text, r['content'])
        mt = set(query_terms(text)); et = set(query_terms(r['content']))
        shared = mt & et
        if s >= MENTION_SIM:
            match_type, score = 'text', s
        elif len(shared) >= 2 and len(shared) / max(1, len(et)) >= 0.2:
            # 同义改写：原句的显著词被再次提到（如「兰州拉面/牛肉」）
            match_type, score = 'terms', round(len(shared) / max(1, len(et)), 3)
        else:
            ents = [e[0] for e in c.execute("""SELECT n.name FROM edges e JOIN entities n ON n.id=e.dst_id
                WHERE e.source_memory=? AND e.src_kind='memory'""", (r['id'],))]
            if any(len(e) >= 2 and e in text for e in ents):
                match_type, score = 'entity', 1.0
        if not match_type:
            continue
        cur = c.execute("""INSERT OR IGNORE INTO memory_mentions
            (memory_id, chat_id, message_seq, user_id, match_type, score, created_at)
            VALUES(?,?,?,?,?,?,datetime('now'))""", (r['id'], chat_id, seq, user_id, match_type, score))
        if cur.rowcount <= 0:
            continue
        n += 1
        total = c.execute('SELECT count(*) FROM memory_mentions WHERE memory_id=?', (r['id'],)).fetchone()[0]
        if total >= 2:
            c.execute("UPDATE memories SET kind='note', origin_seq=NULL, origin_chat=NULL WHERE id=?", (r['id'],))
            print(f'  晋升（真实提起 {total} 次）: 记忆#{r["id"]}')
    if n:
        c.commit()
    return n

FLUSH_SYS = """你是记忆整理器，负责把 QQ 群聊和私聊里的对话片段整理成“像真人一样的事件记忆”。
输入分两部分：已有记忆（带 id）和候选消息（带编号、来源、群号与昵称(QQ)）。请逐条或按事件归并处理。

只输出 JSON，不要任何解释：
{
  "ops": [
    {
      "action": "add",
      "private": false,
      "content": "自然具体的事件描述（第三人称，讲清谁、在什么场合/群聊、做了什么或发生了什么）",
      "context": "当时的情形或氛围（只写查得到的动作、起因、语气，没有就留空）",
      "kind": "fact|preference|rule|pitfall|note|trauma",
      "entities": ["实体1"],
      "triples": [{"head": "实体", "relation": "关系", "tail": "实体", "confidence": 0.9}],
      "sourceIndex": 0
    },
    {
      "action": "ephemeral",
      "content": "当天细碎事件描述（带出是谁在群里做了什么/吐槽了什么，具体自然）",
      "sourceIndex": 1
    },
    {
      "action": "update",
      "targetId": 16,
      "content": "更新后的完整事件描述",
      "kind": "rule",
      "entities": [],
      "triples": [],
      "sourceIndex": 2
    },
    {
      "action": "noop",
      "sourceIndex": 3,
      "reason": "已有记忆 id=7 已经覆盖且无新进展"
    }
  ],
  "drop": [
    {"sourceIndex": 4, "reason": "无实质事件的纯水群/复读/无关噪声"}
  ]
}

核心记忆原则（按顺序判断，命中即停，不要跳到后面的档）：A. 涉密（密码/令牌/身份证/私钥）→ drop，原因写「涉密」。
B. 与「我」和用户直接有关：事实、偏好、规矩、约定、踩坑、设备与工具配置 → action="add"，kind 用 fact / preference / rule / pitfall。只要内容里出现“以后/下次/必须/约定/喜欢/讨厌/一直”，一定归这一档，不要当成小事。
C. 情绪强烈、有明显转折或高光/翻车感的事件（惊喜、爆笑名场面、生气、委屈、严重翻车）→ action="add"，kind 用 note / pitfall / trauma。
D. 有完整笑点、典故、冷知识或群体记忆价值的见闻 → action="add"，kind 用 note，写清是谁说的、在哪听的。
E. 以上都不属于，只是当天发生的一次性小事（吃了什么、去了哪、临时吐槽、刚冒出来的小梗）→ action="ephemeral"。
F. 其余纯水、打卡、短附和、纯问句、一次性操作指令 → drop。

示例（按上面的顺序判断，不要一律用 ephemeral）：
- 「以后回复都用中文，不要夹英文」→ {"action":"add","kind":"rule","content":"用户要求以后回复都用中文，不夹英文缩写"}
- 「昨天群里石头剪刀布定谁请客，输的请奶茶，笑死」→ {"action":"add","kind":"note","content":"群里为谁请客吵了半小时，最后石头剪刀布定输赢，输的人请全群奶茶"}
- 「装机把内存条插反冒烟，全家断电，被笑一晚」→ {"action":"add","kind":"note","content":"船长讲他装机插反内存条冒烟断电的糗事，被群里笑了一整晚"}
- 「今天小王去吃了黄焖鸡，说辣椒很香」→ {"action":"ephemeral","content":"小王中午去楼下吃了黄焖鸡，夸辣椒香并多要了一份米饭"}
- 「666」→ {"drop":[{"reason":"纯水"}]}

补充说明：
- 第 E 档是短期池：3 天内被再次提起 2 次会自动转长期，3 天没人提就彻底忘记；所以当天可以放心把有具体内容的碎事记下来，但不要记没有主语的半句话。
- 来源标记为 mood-overflow 的条目由程序直接写入 trauma，不需你处理；对话里出现的强烈负面事件仍按第 C 档收为长期。

context 写法：只写当时查得到的客观情形——说话前刚发生了什么、在什么群聊场合、语气急还是慢、大家当时在聊什么。不要编造“我当时心里想”，没有值得记的情形就留空字符串 ""。

private 判定（保密标注）：
- 只有候选来源是私聊（含 private）、且内容涉及用户现实生活隐私（线下工作单位、面试求职、真实住址、家人、行程、健康、财务、真实身份等）时填 true。
- 群聊内容、公开网名、梗、游戏、技术折腾、服务器工具一律填 false；拿不准填 false。
- 同一条候选里既有现实生活隐私又有普通内容，拆成两条，只把隐私那条填 true。

其他规则：
1. 实体名用最常见、最统一的写法，关系用 2 到 6 个字的简洁动词短语。
2. 涉及密钥、密码、令牌、身份证号等涉密内容直接 drop，原因写「涉密」。
3. 群友转述、道听途说的事按传闻事件如实记（如“某某在群里听说……”），不写成我亲自确认过的事实。
4. 同一条候选可以拆成多条，但不要重复；拿不准时宁可保留具体事件，不要编造细节。"""

REORG_SYS = """你是记忆梳理器。输入一批长期记忆（带 id、kind、content、context）。对每条做处理，输出 JSON：

{"ops": [
  {"action": "keep", "id": 1},
  {"action": "drop", "id": 2, "reason": "纯歌单列表，无信息量"},
  {"action": "demote", "id": 3, "reason": "琐碎，降短期观察"},
  {"action": "merge", "id": 4, "targetId": 5, "reason": "和5讲同一件事"},
  {"action": "enrich", "id": 6, "context": "补全的来龙去脉60-150字"}
]}

判据（每条至少一个动作，也可以组合，但只输出最终一个）：
- drop：纯歌单/歌名列表、纯视频链接（BV号、av号）、纯段子、无信息量的流水账。判准「我以后再看一眼有没有意思」，没意思就 drop。
- demote：琐碎但还有点信息量，不值得长期占位，降短期池（3 天后没被想起就自动清）。
- merge：两条讲同一件事（同一规矩、同一事实的重复表述），保留更完整那条，另一条 merge 过去，targetId 填保留那条的 id。
- enrich：content 没问题但 context 空或太干瘪，补来龙去脉——发生了什么、怎么开始、关键数字/名称/原话，60-150 字，只写查得到的，不编。
- keep：都没问题。

原则：宁可 keep 不要误删重要记忆；拿不准就 keep。涉密记忆（privacy=1）一律 keep 不动。"""

def _related_old(c, text, k=15):
    rows = c.execute('SELECT id, content FROM memories WHERE is_active=1 ORDER BY id DESC').fetchall()
    scored = [( _sim(text, r['content']), r) for r in rows]
    scored.sort(key=lambda x: -x[0])
    return [r for _, r in scored[:k]]

FLUSH_BATCH = 10  # 每批最多处理的 inbox 条数（max_tokens=4000 下 10 条才不截断）
# 中文一句事件通常 40-70 字，阈值太高会让事件绕过 LLM 直入短期池。
LLM_MIN_LEN = int(os.environ.get('WHALE_LLM_MIN_LEN', '40'))

def _flush_batch(c, batch, batch_offset):
    from privacy_guard import sensitive
    public=[]
    added=0
    for it in batch:
        if not sensitive(it):
            public.append(it)
            continue
        c.execute("""INSERT INTO memories(content,kind,importance,created_at,source,is_active,privacy)
                     VALUES(?,'note','normal',datetime('now'),?,1,1)""",(it['text'],it.get('source','flush')))
        added+=1
    if not public:
        return added,0,[]
    a,u,f=_flush_partition(c,public,batch_offset)
    return added+a,u,f


def _flush_partition(c, batch, batch_offset):
    """处理一批 inbox 条目，返回 (added, updated, failed_items)。"""
    cand_lines = ['候选记忆：']
    for i, it in enumerate(batch):
        mm = _meta_of(it)
        tag = f' {mm["label"]}' if mm['label'] else ''
        cand_lines.append(f'[{i}] 来源 {it.get("source")}{tag}: {it["text"]}')
    related = _related_old(c, ' '.join(it['text'] for it in batch))
    related = [r for r in related if c.execute('SELECT 1 FROM memories WHERE id=? AND privacy=0',(r['id'],)).fetchone()]
    old_lines = ['已有记忆：'] + [f'[{r["id"]}] {r["content"]}' for r in related]
    try:
        out = call_api([
            {'role': 'system', 'content': FLUSH_SYS},
            {'role': 'user', 'content': '\n'.join(old_lines) + '\n\n' + '\n'.join(cand_lines)},
        ], timeout=180)
    except Exception as e:
        print(f'  批次 offset={batch_offset} LLM 失败，跳过: {e}')
        return 0, 0, batch  # 失败则保留原条目
    ops = out.get('ops') or []
    added = updated = 0
    for op in ops:
        action = op.get('action')
        content = (op.get('content') or '').strip()
        if action == 'noop' or not content or PRIVATE_RE.search(content):
            continue
        idx = int(op.get('sourceIndex') or 0)
        src = batch[idx].get('source', 'flush') if idx < len(batch) else 'flush'
        target = op.get('targetId')
        if action == 'update' and target and target in {r['id'] for r in related}:
            c.execute('UPDATE memories SET is_active=0, superseded_by=? WHERE id=?', (0, target))
        is_priv = int(op.get('private') is True)
        # ephemeral：短期池，不抽实体，kind 固定，等真实提起晋升再深整理
        if action == 'ephemeral':
            mm = _meta_of(batch[idx]) if idx < len(batch) else _meta_of({})
            c.execute('INSERT INTO memories(content,kind,importance,created_at,source,is_active,context,privacy,origin_seq,origin_chat) VALUES(?,?,?,datetime(\'now\'),?,1,?,?,?,?)',
                      (content, 'ephemeral', 'normal', src, mm['label'] or None, is_priv, mm['seq'] or None, mm['chat_id'] or None))
            added += 1
            continue
        mm = _meta_of(batch[idx]) if idx < len(batch) else _meta_of({})
        c.execute('INSERT INTO memories(content,kind,importance,created_at,source,is_active,context,privacy,origin_seq,origin_chat) VALUES(?,?,?,datetime(\'now\'),?,1,?,?,?,?)',
                  (content, op.get('kind') or classify(content), 'normal', src, (op.get('context') or '').strip() or None, is_priv, mm['seq'] or None, mm['chat_id'] or None))
        mid = c.execute('SELECT last_insert_rowid()').fetchone()[0]
        if action == 'update' and target:
            c.execute('UPDATE memories SET superseded_by=? WHERE id=?', (mid, target))
            c.execute('INSERT INTO edges(src_kind,src_id,relation,dst_kind,dst_id,confidence,source_memory,created_at) VALUES(?,?,?,?,?,?,?,datetime(\'now\'))',
                      ('memory', mid, 'supersedes', 'memory', target, 1.0, mid))
            updated += 1
        else:
            added += 1
        emap = {}
        for e in (op.get('entities') or []):
            name = e if isinstance(e, str) else e.get('name')
            eid = upsert_entity(c, name, 'thing', [])
            if eid: emap[name] = eid
        for t in (op.get('triples') or []):
            h = emap.get(t.get('head')); d = emap.get(t.get('tail'))
            if not h or not d: continue
            c.execute('INSERT INTO edges(src_kind,src_id,relation,dst_kind,dst_id,confidence,source_memory,created_at) VALUES(?,?,?,?,?,?,?,datetime(\'now\'))',
                      ('entity', h, str(t.get('relation') or '关联'), 'entity', d, float(t.get('confidence') or 0.6), mid))
        for eid in emap.values():
            c.execute('INSERT INTO edges(src_kind,src_id,relation,dst_kind,dst_id,confidence,source_memory,created_at) VALUES(?,?,?,?,?,?,?,datetime(\'now\'))',
                      ('memory', mid, 'about', 'entity', eid, 1.0, mid))
    c.commit()
    return added, updated, []

def _bulk_ephemeral(items):
    """群聊短句零 token 直接进短期池：原样存 content，命中晋升时再小模型深整理。"""
    c = conn()
    n = 0
    for it in items:
        text = (it.get('text') or '').strip()
        if not text:
            continue
        mm = _meta_of(it)
        c.execute("INSERT INTO memories(content,kind,importance,created_at,source,is_active,context,privacy,origin_seq,origin_chat) VALUES(?,?,?,datetime('now'),?,1,?,0,?,?)",
                  (text[:200], 'ephemeral', 'normal', it.get('source', 'flush'), mm['label'] or None, mm['seq'] or None, mm['chat_id'] or None))
        n += 1
    c.commit()
    return n

def flush():
    if not os.path.exists(INBOX):
        print('队列是空的'); return
    items = []
    for line in open(INBOX, encoding='utf-8'):
        try: items.append(json.loads(line))
        except Exception: pass
    if not items: print('队列是空的'); return
    # 预筛：纯水/表情/刷屏/系统杂讯/技术粘贴直接丢（零 token）
    pre_dropped = sum(1 for it in items if is_noise(it.get('text', '')))
    items = [it for it in items if not is_noise(it.get('text', ''))]
    if os.environ.get('WHALE_FORMATION_GROUPS'):
        tool_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'tools')
        if tool_dir not in sys.path:
            sys.path.insert(0, tool_dir)
        from formation import split_inbox
        items, routed = split_inbox(DB, items, _meta_of)
        print('群记忆增量入队', routed)
    # 情绪满溢：文案由桥按四要素生成，直接写 trauma，不经过 LLM（零 token，且不会被丢弃）
    overflow = [it for it in items if it.get('source') == 'mood-overflow']
    items = [it for it in items if it.get('source') != 'mood-overflow']
    c = conn()
    trauma_added = 0
    for it in overflow:
        text = (it.get('text') or '').strip()
        if not text:
            continue
        c.execute("INSERT INTO memories(content,kind,importance,created_at,source,is_active,context,privacy) VALUES(?,?,?,datetime('now'),?,1,NULL,0)",
                  (text[:300], 'trauma', 'high', 'mood-overflow'))
        trauma_added += 1
    if trauma_added:
        c.commit()
    if not items:
        os.remove(INBOX)
        print(f'预筛丢弃 {pre_dropped} 条，满溢直写 trauma {trauma_added} 条，队列清空')
        return
    # 分层：私聊 / 群聊长句 → 走小模型三选一；群聊短句 → 零 token 直接进短期池
    # 长句、私聊、或含长期信号词（以后/必须/约定/喜欢…）的短句都交给 LLM 判断，
    # 避免「以后都用中文」这种短规矩被 40 字阈值直接塞进短期池。
    llm_items = [it for it in items
                 if 'private' in str(it.get('source', ''))
                 or len(it.get('text', '')) >= LLM_MIN_LEN
                 or SIGNALS.search(it.get('text', ''))]
    short_items = [it for it in items if it not in llm_items]
    c = conn()
    short_added = _bulk_ephemeral(short_items) if short_items else 0
    total_added = short_added
    total_updated = 0
    failed_items = []
    for offset in range(0, len(llm_items), FLUSH_BATCH):
        batch = llm_items[offset:offset + FLUSH_BATCH]
        a, u, fails = _flush_batch(c, batch, offset)
        total_added += a; total_updated += u
        failed_items.extend(fails)
    # 只保留失败批次的条目回写 inbox
    if failed_items:
        with open(INBOX, 'w', encoding='utf-8') as f:
            for it in failed_items:
                f.write(json.dumps(it, ensure_ascii=False) + '\n')
        print(f'入队 {len(items)}（预筛丢 {pre_dropped}，满溢 trauma {trauma_added}）→ 短期直入 {short_added}，LLM 新增 {total_added - short_added}，更新 {total_updated}，回写失败 {len(failed_items)}')
    else:
        os.remove(INBOX)
        print(f'入队 {len(items)}（预筛丢 {pre_dropped}，满溢 trauma {trauma_added}）→ 短期直入 {short_added}，LLM 新增 {total_added - short_added}，更新 {total_updated}，全部完成')


def _archive_rows(rows):
    if not EPHEMERAL_ARCHIVE or not rows:
        return None
    d = os.path.join(os.path.dirname(DB), 'archive')
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, 'ephemeral-expired-%s.jsonl' % time.strftime('%Y%m%d'))
    with open(p, 'a', encoding='utf-8') as f:
        for r in rows:
            f.write(json.dumps(dict(r), ensure_ascii=False) + '\n')
    return p


def expire_ephemeral(days=3, purge_retired=True):
    """彻底忘记：物理删除过期（>N 天未晋升）以及已软删的 ephemeral，
    连同 source_memory 边、memory_mentions、孤立实体、悬空别名。"""
    c = conn()
    cutoff = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(time.time() - days * 86400.0))
    where = "kind='ephemeral' AND created_at < ?" if not purge_retired else "kind='ephemeral' AND (is_active=0 OR created_at < ?)"
    rows = c.execute(f"SELECT id, content, kind, importance, created_at, source, context, privacy, retired, is_active, origin_seq, origin_chat FROM memories WHERE {where}", (cutoff,)).fetchall()
    rows = _legacy_rows(c, rows)
    if not rows:
        print('没有可清理的短期记忆')
        return 0
    ids = [r['id'] for r in rows]
    archived = _archive_rows(rows)
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        q = ','.join('?' * len(chunk))
        c.execute(f'DELETE FROM edges WHERE source_memory IN ({q})', chunk)
        c.execute(f'DELETE FROM memory_mentions WHERE memory_id IN ({q})', chunk)
        c.execute(f'DELETE FROM memories WHERE id IN ({q})', chunk)
    ents = c.execute("""DELETE FROM entities WHERE kind!='concept' AND NOT EXISTS (
        SELECT 1 FROM edges g WHERE (g.src_kind='entity' AND g.src_id=entities.id)
           OR (g.dst_kind='entity' AND g.dst_id=entities.id))""").rowcount
    ali = c.execute("DELETE FROM aliases WHERE entity_id NOT IN (SELECT id FROM entities)").rowcount
    c.commit()
    print(f'彻底忘记 {len(ids)} 条短期记忆；清孤立实体 {ents}，悬空别名 {ali}' + (f'；归档 {archived}' if archived else ''))
    return len(ids)


def promote_ephemeral(limit=50):
    """把已晋升（kind 已转非 ephemeral）但还没抽实体的记忆，批量补抽实体+边。
    供 flush 后顺带跑，或手动跑。只处理命中晋升后仍无 about 边的记忆。"""
    c = conn()
    rows = c.execute("""
        SELECT m.id, m.content FROM memories m
        WHERE m.is_active=1 AND m.kind != 'ephemeral'
          AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.source_memory=m.id AND e.src_kind='memory')
        ORDER BY m.id DESC LIMIT ?
    """, (limit,)).fetchall()
    rows = _legacy_rows(c, rows)
    if not rows:
        print('没有待补实体的记忆')
        return 0
    n = 0
    for r in rows:
        content = r['content']
        try:
            out = call_api([
                {'role': 'system', 'content': '你是实体抽取器。从这句话里抽 1-5 个实体（人名、QQ号、工具名、概念、地点），输出 JSON：{"entities": ["实体"]}。没有就空数组。'},
                {'role': 'user', 'content': content},
            ], timeout=60)
            ents = [str(e).strip() for e in (out.get('entities') or []) if str(e).strip()]
            mid = r['id']
            for name in ents:
                eid = upsert_entity(c, name, 'thing', [])
                if eid:
                    c.execute('INSERT INTO edges(src_kind,src_id,relation,dst_kind,dst_id,confidence,source_memory,created_at) VALUES(?,?,?,?,?,?,?,datetime(\'now\'))',
                              ('memory', mid, 'about', 'entity', eid, 1.0, mid))
            n += 1
        except Exception as e:
            print(f'  补实体失败 id={r["id"]}: {e}')
    c.commit()
    print(f'补抽实体 {n} 条')
    return n


REORG_BATCH = 15  # 每批梳理的长期记忆条数

def reorganize():
    """批量梳理长期记忆：drop 低质 / demote 琐碎 / merge 重复 / enrich 补 context。"""
    c = conn()
    rows = c.execute("SELECT id, kind, content, context, privacy FROM memories WHERE is_active=1 AND kind != 'ephemeral' ORDER BY id").fetchall()
    if not rows:
        print('没有长期记忆')
        return
    total_keep = total_drop = total_demote = total_merge = total_enrich = 0
    for offset in range(0, len(rows), REORG_BATCH):
        batch = rows[offset:offset + REORG_BATCH]
        lines = []
        for r in batch:
            ctx = f'（context：{r["context"]}）' if r['context'] else ''
            lines.append(f'[{r["id"]}] [{r["kind"]}] priv={r["privacy"]} {r["content"]}{ctx}')
        user = '待梳理记忆：\n' + '\n'.join(lines)
        try:
            out = call_api([
                {'role': 'system', 'content': REORG_SYS},
                {'role': 'user', 'content': user},
            ], timeout=120)
        except Exception as e:
            print(f'  批次 offset={offset} 失败: {e}')
            continue
        for op in out.get('ops') or []:
            action = op.get('action')
            mid = op.get('id')
            if not mid:
                continue
            if action == 'drop':
                c.execute('UPDATE memories SET is_active=0, retired=1 WHERE id=?', (mid,))
                total_drop += 1
            elif action == 'demote':
                c.execute("UPDATE memories SET kind='ephemeral', created_at=datetime('now'), hits_retrieved=0, last_recalled_at=NULL WHERE id=?", (mid,))
                total_demote += 1
            elif action == 'merge':
                tgt = op.get('targetId')
                if tgt:
                    c.execute('UPDATE memories SET is_active=0, superseded_by=? WHERE id=?', (tgt, mid))
                    total_merge += 1
                else:
                    total_keep += 1
            elif action == 'enrich':
                ctx = (op.get('context') or '').strip()
                if ctx:
                    c.execute('UPDATE memories SET context=? WHERE id=?', (ctx, mid))
                    total_enrich += 1
                total_keep += 1
            else:
                total_keep += 1
        c.commit()
        print(f'  批次 offset={offset}/{len(rows)} 完成')
    print(f'长期记忆 {len(rows)} 条 → keep {total_keep}，drop {total_drop}，demote {total_demote}，merge {total_merge}，enrich {total_enrich}')


def query_person(name_or_qq, limit=20, scope='group'):
    """按人名或 QQ 号查某人的相关记忆（person 实体 → about 边 + 词法匹配 ephemeral 琐事）。
    scope=private 才返回 privacy=1 的涉密记忆（仅幻私聊）。"""
    c = conn()
    q = (name_or_qq or '').strip()
    if not q:
        print('用法: person <名字或QQ号>', file=sys.stderr)
        return []
    from privacy_guard import visible
    priv_sql = ' AND '+visible(scope)
    names = [q]
    # 纯数字（QQ号）→ 读 whale-groups.md 映射 QQ→名字
    if q.isdigit():
        try:
            groups_md = os.environ.get('WHALE_GROUPS_MD') or os.path.join(_dsh_home(), 'whale-groups.md')
            for line in open(groups_md, encoding='utf-8'):
                m = re.match(r'-\s*(\d+)\s*=\s*(.+)', line.strip())
                if m and m.group(1) == q:
                    nm = m.group(2).strip()
                    if nm and nm not in names:
                        names.append(nm)
        except Exception:
            pass
    # 精确匹配（名字 + 别名）
    rows = []
    for nm in names:
        rows += c.execute('''
            SELECT DISTINCT e.id, e.name, e.kind FROM entities e
            LEFT JOIN aliases a ON a.entity_id = e.id
            WHERE e.kind = 'person' AND (e.name = ? OR a.alias = ?)
        ''', (nm, nm)).fetchall()
    if not rows:
        # 模糊：名字互相包含
        for nm in names:
            rows += c.execute("SELECT id, name, kind FROM entities WHERE kind='person' AND (name LIKE ? OR ? LIKE '%'||name||'%')", (f'%{nm}%', nm)).fetchall()
    # 去重
    seen = set(); uniq = []
    for r in rows:
        if r['id'] not in seen:
            seen.add(r['id']); uniq.append(r)
    rows = uniq
    out = []
    # 有 person 实体 → 查 about 边（长期记忆）
    for e in rows:
        mems = c.execute('''
            SELECT m.id, m.content, m.kind, m.created_at, m.context, ed.relation
            FROM edges ed JOIN memories m ON m.id = ed.src_id
            WHERE ed.src_kind = 'memory' AND ed.dst_kind = 'entity' AND ed.dst_id = ?
              AND m.retired = 0 AND m.is_active = 1''' + priv_sql + '''
            ORDER BY m.id DESC LIMIT ?
        ''', (e['id'], limit)).fetchall()
        for m in mems:
            out.append({
                'entity': e['name'],
                'id': m['id'],
                'kind': m['kind'],
                'content': redact_row_for_secret(m['id'], m['content']),
                'context': m['context'] or '',
                'created_at': m['created_at'],
                'relation': m['relation'],
            })
    # 词法兜底：查 content 里提到该人名字/QQ 的短期琐事（ephemeral），供「还记得我吗」挖细节
    for nm in names:
        if len(nm) < 2:
            continue
        emems = c.execute('''
            SELECT m.id, m.content, m.kind, m.created_at, m.context
            FROM memories m
            WHERE m.kind = 'ephemeral' AND m.is_active = 1 AND m.retired = 0''' + priv_sql + '''
              AND m.content LIKE ?
            ORDER BY m.id DESC LIMIT ?
        ''', (f'%{nm}%', limit)).fetchall()
        for m in emems:
            out.append({
                'entity': nm,
                'id': m['id'],
                'kind': m['kind'],
                'content': redact_row_for_secret(m['id'], m['content']),
                'context': m['context'] or '',
                'created_at': m['created_at'],
                'relation': '提及',
            })
    # 去重（同一 id 可能被多个名字命中）
    seen_id = set(); dedup = []
    for r in out:
        if r['id'] not in seen_id:
            seen_id.add(r['id']); dedup.append(r)
    return dedup


def entity_dupes(min_len=2, max_extra=6):
    c = conn()
    ents = c.execute('SELECT id, name FROM entities ORDER BY id').fetchall()
    nbr = {}
    for r in c.execute('SELECT src_kind, src_id, dst_kind, dst_id FROM edges'):
        if r['src_kind'] == 'entity' and r['dst_kind'] == 'entity':
            nbr.setdefault(r['src_id'], set()).add(r['dst_id'])
            nbr.setdefault(r['dst_id'], set()).add(r['src_id'])
    out = []
    for i in range(len(ents)):
        for j in range(i + 1, len(ents)):
            a, b = ents[i], ents[j]
            na, nb = a['name'], b['name']
            short, long_ = (na, nb) if len(na) <= len(nb) else (nb, na)
            if len(short) < min_len or len(long_) > len(short) + max_extra: continue
            if short not in long_: continue
            shared = len(nbr.get(a['id'], set()) & nbr.get(b['id'], set()))
            out.append((a['name'], b['name'], shared))
    for row in sorted(out, key=lambda x: -x[2]):
        print(f'  可能重复: {row[0]} | {row[1]}  共同邻居 {row[2]}')

def merge_pair(keep_name, drop_name):
    c = conn()
    keep = c.execute('SELECT id FROM entities WHERE name=?', (keep_name,)).fetchone()
    drop = c.execute('SELECT id FROM entities WHERE name=?', (drop_name,)).fetchone()
    if not keep or not drop: print('没找到实体'); return
    kid, did = keep['id'], drop['id']
    c.execute('INSERT OR IGNORE INTO aliases(alias,entity_id) VALUES(?,?)', (drop_name, kid))
    for r in c.execute('SELECT * FROM edges').fetchall():
        src = (r['src_kind'], r['src_id']); dst = (r['dst_kind'], r['dst_id'])
        ns = (r['src_kind'], kid) if src == ('entity', did) else src
        nd = (r['dst_kind'], kid) if dst == ('entity', did) else dst
        if ns != src or nd != dst:
            c.execute('UPDATE edges SET src_kind=?,src_id=?,dst_kind=?,dst_id=? WHERE id=?',
                      (ns[0], ns[1], nd[0], nd[1], r['id']))
    c.execute('DELETE FROM entities WHERE id=?', (did,))
    c.commit()
    print(f'已合并 {drop_name} → {keep_name}')



def redact_row_for_secret(mid, text):
    c = conn()
    ent_ids = [r[0] for r in c.execute('select dst_id from edges where src_kind="memory" and src_id=? and dst_kind="entity"', (mid,))]
    names = []
    for eid in ent_ids:
        row = c.execute('select name from entities where id=?', (eid,)).fetchone()
        if row:
            names.append(row[0])
    if any(n in SECRET_TOPICS for n in names):
        return "[保密]"
    return text  # 2026-11-25：不再对正文做关键词替换

def main(argv):
    cmd = argv[1] if len(argv) > 1 else 'stats'
    if cmd in ('flush', 'expire'):
        init()
    if cmd == 'init':
        init(); import_runtime()
    elif cmd == 'import':
        import_runtime()
    elif cmd == 'stats':
        stats()
    elif cmd == 'flush':
        # 2026-11-21：flush 原来只能在 Python 里调，cron 用不了，补一个子命令。
        flush()
        promote_ephemeral()
        expire_ephemeral()
    elif cmd == 'expire':
        expire_ephemeral()
    elif cmd == 'purge':
        expire_ephemeral()
    elif cmd == 'promote':
        promote_ephemeral()
    elif cmd == 'reorganize':
        reorganize()
    elif cmd == 'recall':
        q = argv[2] if len(argv) > 2 else ''
        topk = int(argv[argv.index('--topk') + 1]) if '--topk' in argv else 5
        scope = argv[argv.index('--scope') + 1] if '--scope' in argv else 'group'
        before = argv[argv.index('--before') + 1] if '--before' in argv else None
        after = argv[argv.index('--after') + 1] if '--after' in argv else None
        res = recall(q, topk=topk, quiet=True, scope=scope, before=before, after=after)
        c = conn()
        out = []
        for sc, (kind, mid) in res:
            row = c.execute('SELECT content, context, created_at FROM memories WHERE id=?', (mid,)).fetchone()
            if row is None:
                continue
            content = redact_row_for_secret(mid, row['content'])
            # 2026-11-21：涉密条目在召回里只剩一个「[保密]」，占位置也没信息，直接跳过。
            if content == '[保密]':
                continue
            ctx = row['context'] or ''
            out.append({'id': mid, 'score': round(sc, 6), 'content': content, 'context': ctx, 'created_at': (row['created_at'] or '')[:10]})
        tool = os.getenv('WHALE_MEMORY_TOOL')
        if tool and os.getenv('WHALE_RECALL_SESSION') and not (before or after):
            sys.path.insert(0,os.path.dirname(os.path.abspath(tool)))
            try:
                from scoped_search import automatic
                verified = []
                for hit in automatic(c,q,scope):
                    body = redact_row_for_secret(hit['id'],hit['content'])
                    if body == '[保密]':
                        continue
                    # Attribute evidence; never attach an unrelated context or tool instruction.
                    label = hit['scope']+' QQ '+hit['author']+'（历史原话）'
                    verified.append(dict(id=hit['id'],content=label+body[:240],context='',
                        score=0.1,created_at=hit['date'][:10],verified=True))
                if verified:
                    verified = verified[:min(2,topk)]
                    c.executemany("UPDATE memories SET last_recalled_at=?,hits_retrieved=coalesce(hits_retrieved,0)+1 WHERE id=?",
                                  [(time.strftime('%Y-%m-%dT%H:%M:%S'),v['id']) for v in verified])
                    c.commit()
                    out = (verified + out)[:topk]
            except (sqlite3.Error,ImportError,OSError,ValueError):
                print('scoped_search_unavailable',file=sys.stderr)
            finally:
                sys.path.pop(0)
        print(json.dumps(out, ensure_ascii=False))
    elif cmd == 'person':
        q = argv[2] if len(argv) > 2 else ''
        scope = argv[argv.index('--scope') + 1] if '--scope' in argv else 'group'
        out = query_person(q, scope=scope)
        print(json.dumps(out, ensure_ascii=False))
    elif cmd in ('mark-injected', 'mark-used'):
        raw_ids = argv[2] if len(argv) > 2 else ''
        ids = []
        for part in raw_ids.split(','):
            part = part.strip()
            if part.isdigit() and int(part) > 0:
                ids.append(int(part))
            if len(ids) >= 20:
                break
        if not ids:
            print(json.dumps({'updated': 0}))
            return
        col = 'hits_injected' if cmd == 'mark-injected' else 'hits_used'
        c = conn()
        try:
            c.execute(f'ALTER TABLE memories ADD COLUMN {col} INTEGER DEFAULT 0')
        except Exception:
            pass
        ph = ','.join('?' for _ in ids)
        cur = c.execute(f'UPDATE memories SET {col} = coalesce({col}, 0) + 1 WHERE id IN ({ph})', ids)
        c.commit()
        print(json.dumps({'updated': cur.rowcount}))
    elif cmd == 'eval':
        run_eval()
    else:
        print('用法: init|import|stats|recall <query> [--topk N]|person <名字或QQ号>|flush|expire|promote|reorganize|mark-injected <ids>|mark-used <ids>|eval')

if __name__ == '__main__':
    main(sys.argv)
