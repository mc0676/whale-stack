"""Local classification and fail-closed access rules for legacy memories."""
import os
import re

# Shared by historical classification, SQLite triggers and pre-summary routing.
LIFE = tuple("""真名 本名 真实姓名 真实身份 身份证 护照号 出生日期 家庭住址 住址 住在 住址 家住 我家在 家里人
爸爸 妈妈 父亲 母亲 家人 男朋友 女朋友 老婆 老公 婚姻 伴侣 前任 父母
就读 学校 宿舍 班级 学号 工作单位 公司地址 上班 下班 同事 工资 薪资 月薪 面试 求职 简历 离职 入职
行程 航班 车票 回家 搬家 出差 酒店 定位 收货地址 快递地址
生病 医院 看病 就医 病史 病历 确诊 诊断 服药 吃药 抑郁 焦虑症 失眠 手术 身体状况
收入 存款 欠款 还贷 负债 银行卡 支付密码 私钥 密码 验证码 手机号 电话号码 联系方式 微信号
隐私 保密 别告诉 不要告诉 不许说 不要外传 不公开 现实生活 线下见面""".split())

def sensitive(item):
    text=str(item.get('text') or '')
    return (item.get('privacy') or (item.get('meta') or {}).get('privacy')
            or 'private' in str(item.get('source')).lower() or any(word in text for word in LIFE)
            or bool(re.search(r'1[3-9][0-9]{9}|[0-9]{17}[0-9Xx]',text)))

def visible(scope):
    # Only the adapter sets this variable, never accept bare "private" from CLI.
    qq=os.environ.get('WHALE_VERIFIED_PRIVATE_QQ','')
    public="(m.privacy IS 0 AND lower(coalesce(m.source,'')) NOT LIKE '%private%' AND lower(coalesce(m.source,'')) NOT LIKE 'bili:%')"
    if not re.fullmatch(r'[1-9][0-9]{3,19}',qq) or scope not in ('private:'+qq, 'bili:owner'):
        return public
    return ("("+public+" OR m.source IN ('chat:private:"+qq+"','chat:onebot-private-"+qq+
            "') OR m.source GLOB 'chat:onebot-private-"+qq+"-*'"
            " OR lower(coalesce(m.source,'')) LIKE 'bili:%')")

def install(db):
    db.execute('CREATE TABLE IF NOT EXISTS whale_privacy_terms(term TEXT PRIMARY KEY)')
    db.executemany('INSERT OR IGNORE INTO whale_privacy_terms VALUES(?)',[(s,) for s in LIFE])
    test='''({p}privacy IS NOT 1 AND (lower(coalesce({p}source,'')) LIKE '%private%'
        OR coalesce({p}content,'')||' '||coalesce({p}context,'') GLOB '*1[3-9]''' + '[0-9]'*9 + '''*'
        OR coalesce({p}content,'')||' '||coalesce({p}context,'') GLOB '*''' + '[0-9]'*17 + '''[0-9Xx]*'
        OR EXISTS (SELECT 1 FROM whale_privacy_terms t
            WHERE instr(coalesce({p}content,'')||' '||coalesce({p}context,''),t.term)>0)))'''
    for event in ('INSERT','UPDATE OF content,context,source,privacy'):
        name='whale_protect_'+event.split()[0].lower()
        db.execute('DROP TRIGGER IF EXISTS '+name)
        db.execute('CREATE TRIGGER '+name+' AFTER '+event+' ON memories WHEN '+test.format(p='NEW.')+
                   ' BEGIN UPDATE memories SET privacy=1 WHERE id=NEW.id; END')
    return db.execute('UPDATE memories SET privacy=1 WHERE '+test.format(p='')).rowcount
