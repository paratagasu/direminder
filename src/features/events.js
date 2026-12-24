// イベント管理：朝リマインド・出欠（ボタン）・各種リマインド・VC参加記録
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, Events } from 'discord.js';
import { joinVoiceChannel, getVoiceConnection } from '@discordjs/voice';
import { client } from '../client.js';
import { db } from '../db.js';
import { GUILD_ID, ANNOUNCE_CHANNEL_ID } from '../config.js';
import { registerCron, stopJob, jobMap } from '../cron.js';
import { cronExprAt, jstParts, WEEKDAYS } from '../time.js';
import { getMembers } from '../members.js';
import { EPHEMERAL } from '../util.js';
import { deleteCalendarEvent, writeParticipantsToCalendar } from '../calendar.js';
import { getGjPoints, checkAchievements, ensureMonthlyCounter } from '../gj.js';
import { requestMinutesTask, taskappEnabled, taskappLink, isTrackable, minutesResultLine, minutesNotNeeded } from '../taskapp.js';

const STATUS_SCHEDULED = 1, STATUS_ACTIVE = 2, STATUS_COMPLETED = 3, STATUS_CANCELED = 4;

// ============================================================
// イベント取得
// ============================================================
function jstDateKey(ts) {
  const p = jstParts(ts);
  return `${p.year}-${p.month}-${p.day}`;
}

export async function fetchTodaysEvents(guild) {
  const all = await guild.scheduledEvents.fetch();
  const today = jstDateKey(Date.now());
  return all.filter(e => jstDateKey(e.scheduledStartTimestamp) === today);
}

export async function fetchWeekEvents(guild) {
  const now = Date.now();
  const weekLater = now + 7 * 24 * 60 * 60 * 1000;
  const all = await guild.scheduledEvents.fetch();
  return all.filter(e => e.scheduledStartTimestamp >= now && e.scheduledStartTimestamp <= weekLater);
}

// ============================================================
// リマインド停止（ミュート）
// ============================================================
// db.data.mutedEvents[eventId] = { name, startTs, all, hideMorning, by, at }
// ・all=false … その回だけ（繰り返しイベントは次の回から元に戻る）
// ・all=true  … 毎回（繰り返しイベントの全ての回）
// ・hideMorning … 朝の出欠カードも出さない
export function getMute(e) {
  const m = db.data.mutedEvents?.[e.id];
  if (!m) return null;
  if (m.all || jstDateKey(m.startTs) === jstDateKey(e.scheduledStartTimestamp)) return m;
  return null;
}

export async function muteEvent(e, { all = false, hideMorning = false, by = null } = {}) {
  db.data.mutedEvents[e.id] = { name: e.name, startTs: e.scheduledStartTimestamp, all, hideMorning, by, at: new Date().toISOString() };
  await db.write();
  await scheduleEventReminders();           // 登録済みのリマインドを止める
  await refreshAttendanceMessage(e.id);     // 今日の出欠カードがあれば表示を更新
}

export async function unmuteEvent(eventId) {
  const m = db.data.mutedEvents?.[eventId];
  if (!m) return null;
  delete db.data.mutedEvents[eventId];
  await db.write();
  await scheduleEventReminders();
  await refreshAttendanceMessage(eventId);
  return m;
}

// 終わった回・消えたイベントのミュートを片付ける
async function pruneMutes(guild) {
  const entries = Object.entries(db.data.mutedEvents ?? {});
  if (entries.length === 0) return;
  const all = await guild.scheduledEvents.fetch();
  let changed = false;
  for (const [id, m] of entries) {
    const e = all.get(id);
    const passed = !m.all && m.startTs < Date.now() - 12 * 60 * 60 * 1000;
    if (!e || passed) { delete db.data.mutedEvents[id]; changed = true; }
  }
  if (changed) await db.write();
}

// VC/ステージのイベントはチャンネルリンク、外部イベントは場所を表示
export function eventPlace(e) {
  if (e.channelId) return `<https://discord.com/channels/${GUILD_ID}/${e.channelId}>`;
  return e.entityMetadata?.location || '（未設定）';
}

function eventUrl(e) { return `https://discord.com/events/${GUILD_ID}/${e.id}`; }

// ============================================================
// ロール管理
// ============================================================
export async function getOrCreateEventRole(guild, event) {
  const existingRoleId = db.data.eventRoles[event.id];
  if (existingRoleId) {
    const role = guild.roles.cache.get(existingRoleId) || await guild.roles.fetch(existingRoleId).catch(() => null);
    if (role) return role;
  }
  await guild.roles.fetch();
  const existing = guild.roles.cache.find(r => r.name === `参加予定_${event.name}`);
  if (existing) { db.data.eventRoles[event.id] = existing.id; await db.write(); return existing; }
  const role = await guild.roles.create({
    name: `参加予定_${event.name}`,
    color: 0x57F287,
    reason: `イベント「${event.name}」用`,
  });
  db.data.eventRoles[event.id] = role.id;
  await db.write();
  console.log(`🎭 ロール作成: "${role.name}"`);
  return role;
}

export async function deleteEventRole(guild, eventId) {
  const roleId = db.data.eventRoles[eventId];
  if (!roleId) return;
  try {
    const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
    if (role) await role.delete();
  } catch (e) { /* 削除済みなど */ }
  delete db.data.eventRoles[eventId];
  await db.write();
}

async function stripAllEventRoles(guild) {
  await guild.roles.fetch();
  const targets = guild.roles.cache.filter(r => r.name.startsWith('参加予定_'));
  for (const role of targets.values()) {
    try { await role.delete('前日ロール削除'); console.log(`🗑️ ロール削除: ${role.name}`); }
    catch (e) { console.error(`❌ ロール削除失敗:`, e.message); }
  }
  db.data.eventRoles = {};
  await db.write();
  console.log('🧹 前日ロールを全削除しました');
}

// ============================================================
// 出欠（ボタン）
// ============================================================
// db.data.attendance[eventId] = { eventName, info: { name, url, time, place, host }, yes: [], no: [], names: {}, channelId, msgId }
// 出欠はイベントごとの埋め込みカード1枚で表示し、ボタンが押されるたびにカードを書き換える

// カードの帯の色
export const CARD_COLORS = { open: 0x57F287, ended: 0x99AAB5, canceled: 0xED4245 };

function buildInfo(e) {
  return {
    name: e.name,
    url: eventUrl(e),
    time: new Date(e.scheduledStartTimestamp).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }),
    place: e.channelId ? `🔊 <#${e.channelId}>` : `📍 ${e.entityMetadata?.location || '場所未設定'}`,
    host: e.creator?.username || '不明',
  };
}

export function attendanceButtons(eventId, disabled = false) {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`att:yes:${eventId}`).setLabel('出席').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`att:no:${eventId}`).setLabel('欠席').setEmoji('❌').setStyle(ButtonStyle.Danger).setDisabled(disabled),
  )];
}

// 出欠をメンバー名単位で集計する。
// アカウントを複数持つメンバーは、どれか1つでも反応していれば回答済み（出席が欠席より優先）
export function summarizeAttendance(att) {
  const yes = [], no = [], unanswered = [];
  const seen = new Set();
  for (const m of getMembers()) {
    const ids = m.discordIds ?? [];
    ids.forEach(id => seen.add(id));
    if (ids.some(id => att.yes.includes(id))) yes.push(m.name);
    else if (ids.some(id => att.no.includes(id))) no.push(m.name);
    else unanswered.push({ name: m.name, id: ids[0] });
  }
  // メンバー表にいない人（ゲストなど）
  for (const id of att.yes) if (!seen.has(id)) yes.push(att.names?.[id] ?? `<@${id}>`);
  for (const id of att.no)  if (!seen.has(id)) no.push(att.names?.[id] ?? `<@${id}>`);
  return { yes, no, unanswered };
}

// 埋め込みのフィールドは1024文字まで
function nameList(names) {
  if (names.length === 0) return '―';
  let out = '';
  for (let i = 0; i < names.length; i++) {
    const rest = `\n…他${names.length - i}人`;
    if ((out + '\n' + names[i]).length > 1024 - rest.length) return out + rest;
    out += (out ? '\n' : '') + names[i];
  }
  return out;
}

// closed: { text, kind: 'ended' | 'canceled' }（受付終了時のみ）
export function buildAttendanceMessage(eventId, att, closed = null) {
  const { yes, no, unanswered } = summarizeAttendance(att);
  const info = att.info;
  const embed = new EmbedBuilder()
    .setColor(closed ? CARD_COLORS[closed.kind] : CARD_COLORS.open)
    .setTitle(info ? info.name : att.eventName)
    .setDescription(info ? `🕘 ${info.time}〜 ｜ ${info.place} ｜ 👤 ${info.host}` : (att.header ?? '―'))
    .addFields(
      { name: `✅ 出席 (${yes.length})`, value: nameList(yes), inline: true },
      { name: `❌ 欠席 (${no.length})`, value: nameList(no), inline: true },
    )
    .setFooter({ text: closed ? closed.text : `${isMutedToday(eventId) ? '🔕 リマインド停止中 ｜ ' : ''}ボタンで出欠を登録（もう一度押すと取り消し）` });
  if (info?.url) embed.setURL(info.url);
  if (getMembers().length > 0) {
    embed.addFields({ name: `❔ 未回答 (${unanswered.length})`, value: nameList(unanswered.map(u => u.name)), inline: true });
  }
  return {
    content: '',
    embeds: [embed],
    components: attendanceButtons(eventId, !!closed),
    allowedMentions: { parse: [] },
  };
}

// 出欠カードは今日のイベントのものなので、今日の回がミュートされているかで判定
function isMutedToday(eventId) {
  const m = db.data.mutedEvents?.[eventId];
  return !!m && (m.all || jstDateKey(m.startTs) === jstDateKey(Date.now()));
}

async function fetchAttendanceMessage(att) {
  const ch = await client.channels.fetch(att.channelId).catch(() => null);
  return ch ? await ch.messages.fetch(att.msgId).catch(() => null) : null;
}

export async function refreshAttendanceMessage(eventId, closed = null) {
  const att = db.data.attendance[eventId];
  if (!att?.msgId) return;
  if (closed) att.closed = closed; // 終了・キャンセル後に押されても表示が戻らないように
  const msg = await fetchAttendanceMessage(att);
  if (!msg) return;
  await msg.edit(buildAttendanceMessage(eventId, att, att.closed ?? null))
    .catch(e => console.error('出欠メッセージ更新失敗:', e.message));
}

async function getEventRoleById(guild, eventId) {
  const roleId = db.data.eventRoles[eventId];
  if (roleId) {
    const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
    if (role) return role;
  }
  const event = await guild.scheduledEvents.fetch(eventId).catch(() => null);
  return event ? getOrCreateEventRole(guild, event) : null;
}

// 出欠を設定（status: 'yes' | 'no' | null）。ロールの付け外しとメッセージ更新も行う
export async function setAttendance(eventId, userId, status, displayName) {
  const att = db.data.attendance[eventId];
  if (!att) return;
  att.yes = att.yes.filter(id => id !== userId);
  att.no  = att.no.filter(id => id !== userId);
  if (status === 'yes') att.yes.push(userId);
  if (status === 'no')  att.no.push(userId);
  att.names ??= {};
  if (displayName) att.names[userId] = displayName;
  await db.write();

  const guild  = await client.guilds.fetch(GUILD_ID);
  const member = await guild.members.fetch(userId).catch(() => null);
  const role   = await getEventRoleById(guild, eventId);
  if (member && role) {
    if (status === 'yes') await member.roles.add(role).catch(() => {});
    else await member.roles.remove(role).catch(() => {});
  }
  console.log(`${status === 'yes' ? '✅' : status === 'no' ? '❌' : '↩️'} ${displayName ?? userId} → ${att.eventName}`);
  await refreshAttendanceMessage(eventId);
}

export async function handleAttendanceButton(interaction) {
  const [, status, eventId] = interaction.customId.split(':');
  const att = db.data.attendance[eventId];
  if (!att || att.closed) return interaction.reply({ content: '⚠️ このイベントの出欠受付は終了しています', flags: EPHEMERAL });
  await interaction.deferReply({ flags: EPHEMERAL });
  const uid = interaction.user.id;
  const current = att.yes.includes(uid) ? 'yes' : att.no.includes(uid) ? 'no' : null;
  const next = current === status ? null : status; // 同じボタンをもう一度押すと取り消し
  await setAttendance(eventId, uid, next, interaction.member?.displayName ?? interaction.user.username);
  const label = { yes: '✅ **出席**', no: '❌ **欠席**' };
  return interaction.editReply(next
    ? `${label[next]} で登録しました（「${att.eventName}」）`
    : `「${att.eventName}」の出欠を取り消しました`);
}

// 旧形式（リアクション式）のメッセージや、ボタン以外で付けられた✅/❌リアクション
export async function handleAttendanceReaction(reaction, user, add) {
  const eventId = db.data.reminderMsgMap?.[reaction.message.id];
  if (!eventId) return false;
  const emoji = reaction.emoji.name;
  if (emoji !== '✅' && emoji !== '❌') return false;
  const status = emoji === '✅' ? 'yes' : 'no';
  const att = db.data.attendance[eventId];
  const guild = await client.guilds.fetch(GUILD_ID);
  const member = await guild.members.fetch(user.id).catch(() => null);
  if (att) {
    const current = att.yes.includes(user.id) ? 'yes' : att.no.includes(user.id) ? 'no' : null;
    if (add) await setAttendance(eventId, user.id, status, member?.displayName ?? user.username);
    else if (current === status) await setAttendance(eventId, user.id, null, member?.displayName ?? user.username);
    return true;
  }
  // 出欠データが無い古いメッセージはロールだけ付け外し（従来の動作）
  if (status !== 'yes' || !member) return true;
  const role = await getEventRoleById(guild, eventId);
  if (!role) return true;
  if (add) await member.roles.add(role).catch(() => {});
  else     await member.roles.remove(role).catch(() => {});
  return true;
}

// ============================================================
// 今日のイベントについて送ったメッセージの記録
// ============================================================
// db.data.eventMessages[eventId] = { name, startTs, msgs: [{ channelId, msgId, kind }] }
// kind: 'card'（出欠カード）| 'notice'（リマインド・開始アナウンスなど）
// イベントが削除・中止・延期されたら、これを見て送ったメッセージを消す
function trackEventMessage(e, msg, kind) {
  if (!msg?.id) return;
  const t = db.data.eventMessages[e.id] ??= { name: e.name, startTs: e.scheduledStartTimestamp, msgs: [] };
  t.name = e.name;
  t.msgs.push({ channelId: msg.channelId, msgId: msg.id, kind });
}

async function deleteTrackedMessages(tracked, { keepCard = false } = {}) {
  const kept = [];
  for (const m of tracked.msgs) {
    if (keepCard && m.kind === 'card') { kept.push(m); continue; }
    const ch = await client.channels.fetch(m.channelId).catch(() => null);
    const msg = ch ? await ch.messages.fetch(m.msgId).catch(() => null) : null;
    await msg?.delete().catch(() => {});
  }
  tracked.msgs = kept;
}

function formatEventTime(ts, { withDate = true } = {}) {
  const p = jstParts(ts);
  const hm = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  return withDate ? `${p.month}/${p.day}(${WEEKDAYS[p.weekday]}) ${hm}` : hm;
}

// 出席と答えていた人（メンションで知らせる）
function attendeesOf(eventId) {
  return [...(db.data.attendance[eventId]?.yes ?? [])];
}

// 今日リマインドしていたイベントが削除・中止された
async function announceEventGone(e, reason) {
  const tracked = db.data.eventMessages[e.id];
  if (!tracked) return false; // 今日は何も送っていない（他の日のイベント・ミュート中など）
  const attendees = attendeesOf(e.id);
  await deleteTrackedMessages(tracked);
  delete db.data.eventMessages[e.id];
  delete db.data.attendance[e.id];
  delete db.data.reminderNotices[e.id];
  await db.write();
  await updateMorningHeader();
  const ch = await client.channels.fetch(ANNOUNCE_CHANNEL_ID);
  const text = reason === 'canceled' ? `🚫 **「${tracked.name}」は中止になったぜ！**` : `🗑️ **「${tracked.name}」は削除されたぜ！**`;
  await ch.send({
    content: `${attendees.map(id => `<@${id}>`).join(' ')}${attendees.length ? '\n' : ''}${text}`,
    allowedMentions: { users: attendees },
  });
  console.log(`🗑️ 今日のイベントの${reason === 'canceled' ? '中止' : '削除'}を通知: "${tracked.name}"`);
  return true;
}

// 今日リマインドしていたイベントの時刻が変わった
async function announceEventMoved(e) {
  const tracked = db.data.eventMessages[e.id];
  if (!tracked || tracked.startTs === e.scheduledStartTimestamp) return;
  const oldTs = tracked.startTs, newTs = e.scheduledStartTimestamp;
  const stillToday = jstDateKey(newTs) === jstDateKey(Date.now());
  // 開始時刻を過ぎてから次の日以降に移った＝繰り返しイベントが開始されないまま次の回に進んだ。延期ではないので知らせない
  if (!stillToday && oldTs < Date.now() - 5 * 60 * 1000) {
    delete db.data.eventMessages[e.id];
    await db.write();
    return;
  }
  const attendees = attendeesOf(e.id);
  if (stillToday) {
    // 今日のうちの時刻変更：出欠カードは残して時刻を書き換え、古い時刻のリマインドだけ消す
    await deleteTrackedMessages(tracked, { keepCard: true });
    tracked.startTs = newTs;
    delete db.data.reminderNotices[e.id];
    const att = db.data.attendance[e.id];
    if (att) { att.info = buildInfo(e); att.eventName = e.name; }
    await db.write();
    await refreshAttendanceMessage(e.id);
  } else {
    // 別の日になった：今日の出欠カードもリマインドも消す（その日の朝に改めて出す）
    await deleteTrackedMessages(tracked);
    delete db.data.eventMessages[e.id];
    delete db.data.attendance[e.id];
    delete db.data.reminderNotices[e.id];
    await db.write();
    const guild = await client.guilds.fetch(GUILD_ID);
    await deleteEventRole(guild, e.id);
    await updateMorningHeader();
  }
  const when = formatEventTime(newTs, { withDate: !stillToday });
  const text = newTs > oldTs
    ? `⏰ **「${e.name}」は${when}に延期されたぜ！**`
    : `⏰ **「${e.name}」は${when}に前倒しになったぜ！**`;
  const ch = await client.channels.fetch(ANNOUNCE_CHANNEL_ID);
  await ch.send({
    content: `${attendees.map(id => `<@${id}>`).join(' ')}${attendees.length ? '\n' : ''}${text}\n🔗 イベント: <${eventUrl(e)}>`,
    allowedMentions: { users: attendees },
  });
  console.log(`⏰ 今日のイベントの時刻変更を通知: "${e.name}"（${formatEventTime(oldTs)} → ${formatEventTime(newTs)}）`);
}

async function postAttendanceMessage(guild, channel, e) {
  await getOrCreateEventRole(guild, e);
  const att = { eventName: e.name, info: buildInfo(e), yes: [], no: [], names: {}, channelId: channel.id, msgId: null };
  db.data.attendance[e.id] = att;
  const sent = await channel.send(buildAttendanceMessage(e.id, att));
  att.msgId = sent.id;
  trackEventMessage(e, sent, 'card');
  db.data.lastReminderMsgIds.push(sent.id);
  db.data.reminderMsgMap[sent.id] = e.id;
  await db.write();
}

// ============================================================
// 朝リマインド
// ============================================================
export async function sendMorningSummary(withEveryone = true) {
  const guild   = await client.guilds.fetch(GUILD_ID);
  const channel = await guild.channels.fetch(ANNOUNCE_CHANNEL_ID);
  await pruneMutes(guild).catch(e => console.error('ミュート整理失敗:', e.message));
  const events  = [...(await fetchTodaysEvents(guild)).values()]
    .filter(e => e.status === STATUS_SCHEDULED || e.status === STATUS_ACTIVE)
    .filter(e => !getMute(e)?.hideMorning) // 「朝の一覧からも外す」ミュート
    .sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp);
  await stripAllEventRoles(guild);
  db.data.attendance = {};
  db.data.reminderNotices = {};
  db.data.lastReminderMsgIds = [];
  db.data.reminderMsgMap = {};
  db.data.lastMorningDate = jstDateKey(Date.now());
  db.data.eventMessages = {};
  await db.write();

  const allowedMentions = { parse: withEveryone ? ['everyone'] : [] };
  const header = await channel.send({ content: morningHeaderText(events.length, withEveryone), allowedMentions });
  // 後でイベントが削除・延期・追加されたら件数を書き換えるために覚えておく
  db.data.morningHeader = { channelId: channel.id, msgId: header.id, withEveryone };
  await db.write();
  for (const e of events) await postAttendanceMessage(guild, channel, e);
}

function morningHeaderText(count, withEveryone) {
  const mention = withEveryone ? '@everyone\n' : '';
  return count > 0 ? `${mention}📅 本日のイベント一覧 (${count}件)` : `${mention}📭 本日のイベントはありません`;
}

// 朝の見出しの件数を、今ある出欠カードの数に合わせて書き換える（編集なので通知は飛ばない）
async function updateMorningHeader() {
  const h = db.data.morningHeader;
  if (!h || db.data.lastMorningDate !== jstDateKey(Date.now())) return;
  const ch = await client.channels.fetch(h.channelId).catch(() => null);
  const msg = ch ? await ch.messages.fetch(h.msgId).catch(() => null) : null;
  if (!msg) return;
  const text = morningHeaderText(Object.keys(db.data.attendance ?? {}).length, h.withEveryone);
  if (msg.content !== text) await msg.edit({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
}

// 朝リマインド後に今日のイベントが作られたら、出欠メッセージを追加で出す
async function postLateEvent(event) {
  if (db.data.lastMorningDate !== jstDateKey(Date.now())) return;
  if (jstDateKey(event.scheduledStartTimestamp) !== jstDateKey(Date.now())) return;
  if (db.data.attendance[event.id]) return;
  if (getMute(event)?.hideMorning) return;
  const guild   = await client.guilds.fetch(GUILD_ID);
  const channel = await guild.channels.fetch(ANNOUNCE_CHANNEL_ID);
  await channel.send({ content: '🆕 本日のイベントが追加されました', allowedMentions: { parse: [] } });
  await postAttendanceMessage(guild, channel, event);
  await updateMorningHeader();
}

// ============================================================
// 出欠とロールの突き合わせ
// ============================================================
// 起動時と /state-import 後に実行する。
// ・旧形式（✅❌リアクション）のメッセージは、リアクションを読み取ってボタン式に変換する
// ・「参加予定_」ロールを出席者と一致させる（停止中の付け外しを反映）
export async function reconcileAttendance() {
  const result = { added: 0, removed: 0, checked: 0, converted: 0 };
  const msgIds = db.data.lastReminderMsgIds ?? [];
  if (msgIds.length === 0) return result;
  const guild = await client.guilds.fetch(GUILD_ID);
  await guild.members.fetch().catch(() => {}); // role.members を正しくするため

  for (const msgId of msgIds) {
    const eventId = db.data.reminderMsgMap?.[msgId];
    if (!eventId) continue;
    let att = db.data.attendance[eventId];

    if (!att) {
      // 旧形式 → ボタン式へ変換
      const event = await guild.scheduledEvents.fetch(eventId).catch(() => null);
      const channel = await guild.channels.fetch(ANNOUNCE_CHANNEL_ID).catch(() => null);
      const msg = channel ? await channel.messages.fetch(msgId).catch(() => null) : null;
      if (!event || !msg) continue;
      if (msg.components?.length > 0) {
        // すでにボタン式に変換済みなのに出欠データが無い（古いエクスポートを読み込んだ等）。
        // リアクションは消えているので、今のロール保持者を出席として復元し、ロールは触らない
        const roleId = db.data.eventRoles[eventId];
        const role = roleId ? await guild.roles.fetch(roleId).catch(() => null) : null;
        const yes = role ? [...role.members.keys()] : [];
        const names = Object.fromEntries(yes.map(id => [id, guild.members.cache.get(id)?.displayName ?? id]));
        db.data.attendance[eventId] = { eventName: event.name, info: buildInfo(event), yes, no: [], names, channelId: channel.id, msgId };
        await db.write();
        await msg.edit(buildAttendanceMessage(eventId, db.data.attendance[eventId])).catch(() => {});
        console.warn(`⚠️ 出欠データが無いため参加予定ロールから復元: "${event.name}"（出席 ${yes.length}名・欠席は不明）`);
        result.checked++;
        continue;
      }
      const readUsers = async (name) => {
        const r = msg.reactions.cache.find(x => x.emoji.name === name);
        if (!r) return [];
        const users = await r.users.fetch({ limit: 100 });
        return [...users.values()].filter(u => !u.bot).map(u => u.id);
      };
      let yes, no;
      try { yes = await readUsers('✅'); no = (await readUsers('❌')).filter(id => !yes.includes(id)); }
      catch (e) { console.error('リアクション読み取り失敗:', e.message); continue; }
      const names = {};
      for (const id of [...yes, ...no]) names[id] = guild.members.cache.get(id)?.displayName ?? id;
      att = { eventName: event.name, info: buildInfo(event), yes, no, names, channelId: channel.id, msgId };
      db.data.attendance[eventId] = att;
      await db.write();
      await msg.edit(buildAttendanceMessage(eventId, att))
        .catch(e => console.error('出欠メッセージ変換失敗:', e.message));
      await msg.reactions.removeAll().catch(() => {}); // 権限が無ければそのまま
      result.converted++;
    }

    const roleId = db.data.eventRoles[eventId];
    const role = roleId ? await guild.roles.fetch(roleId).catch(() => null) : null;
    if (!role) continue;
    const attending = new Set(att.yes);
    for (const uid of attending) {
      if (role.members.has(uid)) continue;
      const member = await guild.members.fetch(uid).catch(() => null);
      if (member && await member.roles.add(role).then(() => true).catch(() => false)) result.added++;
    }
    for (const member of [...role.members.values()]) {
      if (attending.has(member.id)) continue;
      if (await member.roles.remove(role).then(() => true).catch(() => false)) result.removed++;
    }
    result.checked++;
  }
  console.log(`🔁 出欠突き合わせ: ${result.checked}件確認 / 変換 ${result.converted} / 付与 ${result.added} / 解除 ${result.removed}`);
  return result;
}

// ============================================================
// イベントcron登録
// ============================================================
// イベント用cronのキーは `event:<イベントID>:<種類>`。
// 毎回「今あるべきcron」の集合を作り、それ以外の event: cron を止める。
// これでキャンセル・削除・時刻変更・同名イベントにも正しく追従する。
export const EVENT_JOB_PREFIX = 'event:';
const PAST_GRACE_MS = 60 * 1000;

// 同じイベントの古いリマインドを消して、最新の1通だけ残す
// （新しい通知を送ってから消すので、メンションの通知は届いたまま）
// db.data.reminderNotices[eventId] = { channelId, msgId }
async function replaceReminderNotice(eventId, newMsg) {
  const prev = db.data.reminderNotices[eventId];
  if (newMsg) db.data.reminderNotices[eventId] = { channelId: newMsg.channelId, msgId: newMsg.id };
  else delete db.data.reminderNotices[eventId];
  await db.write();
  if (!prev) return;
  const ch = await client.channels.fetch(prev.channelId).catch(() => null);
  const old = ch ? await ch.messages.fetch(prev.msgId).catch(() => null) : null;
  await old?.delete().catch(e => console.error('古いリマインドの削除失敗:', e.message));
}

export async function scheduleEventReminders() {
  const guild  = await client.guilds.fetch(GUILD_ID);
  const events = await fetchTodaysEvents(guild);
  const wanted = new Set();
  const now = Date.now();
  const offsets = db.data.reminderOffsets ?? [60, 15];

  // 過去の時刻は登録しない（日付指定のcronは翌年に発火してしまうため）
  const registerEventCron = (at, fn, desc) => {
    if (at.getTime() < now - PAST_GRACE_MS) return;
    wanted.add(desc);
    registerCron(cronExprAt(at), fn, desc);
  };

  // ミュート中のイベントはリマインド・開始アナウンス・未参加／未開始チェックをすべて行わない
  // （登録しなければ、下の「不要なcronを停止」で既存のものも止まる）
  const targets = [...events.values()].filter(e => !getMute(e));

  for (const offset of offsets) {
    for (const e of targets) {
      if (e.status !== STATUS_SCHEDULED) continue;
      registerEventCron(new Date(e.scheduledStartTimestamp - offset * 60000), async () => {
        const g = await client.guilds.fetch(GUILD_ID);
        const current = (await g.scheduledEvents.fetch()).get(e.id);
        if (current && getMute(current)) return; // 直前にミュートされた場合
        if (!current || current.status !== STATUS_SCHEDULED) return;
        const ch   = await g.channels.fetch(ANNOUNCE_CHANNEL_ID);
        const role = await getOrCreateEventRole(g, current);
        const sent = await ch.send({
          content: `${role}\n⏰ **${offset}分前リマインド** 「${current.name}」\n📍 チャンネル: ${eventPlace(current)}\n🔗 イベント:   <${eventUrl(current)}>`,
          allowedMentions: { roles: [role.id] },
        });
        trackEventMessage(current, sent, 'notice');
        await replaceReminderNotice(e.id, sent);
      }, `${EVENT_JOB_PREFIX}${e.id}:reminder:${offset}`);
    }
  }

  for (const e of targets) {
    if (e.status !== STATUS_SCHEDULED && e.status !== STATUS_ACTIVE) continue;
    const startTs = e.scheduledStartTimestamp;

    // 開始アナウンス
    registerEventCron(new Date(startTs), async () => {
      const g = await client.guilds.fetch(GUILD_ID);
      const current = (await g.scheduledEvents.fetch()).get(e.id);
      if (current && getMute(current)) return; // 直前にミュートされた場合
      if (!current || current.status === STATUS_CANCELED || current.status === STATUS_COMPLETED) return;
      const ch = await g.channels.fetch(ANNOUNCE_CHANNEL_ID);
      // サーバー外（場所指定）のイベントは開催を追跡できないので、議事録タスクの手動作成をお願いする
      // メモに「※議事録不要」があるイベントは、手動作成のお願いも出さない
      const minutesNote = taskappEnabled && !isTrackable(current) && !minutesNotNeeded(current)
        ? `\n📝 このイベントはサーバー外で開催されるため、Botが開催を追跡できず **議事録作成のタスクは自動で作られません**。終わったら、${taskappLink()}で手動で作成してください`
        : '';
      const started = await ch.send({ content: `@everyone\n🚀 **「${current.name}」が始まりました！**\n📍 会場: ${eventPlace(current)}\n🔗 イベント: <${eventUrl(current)}>${minutesNote}`, allowedMentions: { parse: ['everyone'] } });
      // 開始したら直前のリマインドは不要なので消す
      trackEventMessage(current, started, 'notice');
      await replaceReminderNotice(e.id, null);
    }, `${EVENT_JOB_PREFIX}${e.id}:start`);

    // 開始3分後：未参加チェック
    registerEventCron(new Date(startTs + 3 * 60000), async () => {
      const g = await client.guilds.fetch(GUILD_ID);
      const current = (await g.scheduledEvents.fetch()).get(e.id);
      if (current && getMute(current)) return; // 直前にミュートされた場合
      if (!current) return;
      const ch   = await g.channels.fetch(ANNOUNCE_CHANNEL_ID);
      const role = await getOrCreateEventRole(g, current);
      const vcCh = current.channelId ? await g.channels.fetch(current.channelId).catch(() => null) : null;
      if (!vcCh) return;
      // role.members はキャッシュ依存なのでメンバーを取得しておく
      await g.members.fetch().catch(() => {});
      const vcIds     = new Set(vcCh.members?.keys() ?? []);
      const absentees = role.members.filter(m => !vcIds.has(m.id));
      if (absentees.size === 0) return;
      const sent = await ch.send({ content: `⚠️ 以下の出席予定者が参加していません:\n${absentees.map(m => `<@${m.id}>`).join('\n')}`, allowedMentions: { users: [...absentees.keys()] } });
      trackEventMessage(current, sent, 'notice');
    }, `${EVENT_JOB_PREFIX}${e.id}:absence`);

    // 開始5分後：まだ開始していなければ通知
    registerEventCron(new Date(startTs + 5 * 60000), async () => {
      const g = await client.guilds.fetch(GUILD_ID);
      const current = (await g.scheduledEvents.fetch()).get(e.id);
      if (current && getMute(current)) return; // 直前にミュートされた場合
      // 予定(SCHEDULED)のままなら未開始。開催中・完了・キャンセルなら何もしない
      if (!current || current.status !== STATUS_SCHEDULED) return;
      const ch = await g.channels.fetch(ANNOUNCE_CHANNEL_ID);
      const sent = await ch.send({ content: `⚠️ 「${current.name}」はまだ開始されていません` });
      trackEventMessage(current, sent, 'notice');
    }, `${EVENT_JOB_PREFIX}${e.id}:not-started`);
  }

  // 不要になったイベントcron（キャンセル・削除・時刻変更前・過去分・削除したオフセット）を停止
  for (const desc of [...jobMap.keys()]) {
    if (desc.startsWith(EVENT_JOB_PREFIX) && !wanted.has(desc)) {
      stopJob(desc);
      console.log(`🗑️ cronを削除: ${desc}`);
    }
  }
}

// ============================================================
// VCセッション管理
// ============================================================
async function startVcSession(event) {
  if (!event.channelId) return;
  try {
    const guild = await client.guilds.fetch(GUILD_ID);
    const channel = await guild.channels.fetch(event.channelId);
    if (!channel?.isVoiceBased()) return;
    // 参加者記録はVC接続の成否に関係なく先に開始する（記録はvoiceStateUpdateで行うため接続は必須ではない）
    const initialMembers = [...channel.members.keys()].filter(id => id !== client.user.id);
    db.data.activeVcSessions[event.id] = { channelId: event.channelId, participants: initialMembers };
    await db.write();
    console.log(`🎙️ VCセッション開始: "${event.name}" (初期: ${initialMembers.length}名)`);
    try {
      joinVoiceChannel({
        channelId: channel.id,
        guildId: GUILD_ID,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: true,
      });
    } catch (e) { console.error(`⚠️ VC接続失敗（参加者記録は継続）:`, e.message); }
  } catch (e) { console.error(`❌ VCセッション開始失敗:`, e.message); }
}

// 戻り値: 送った「ナイス会議参加」メッセージ（送らなかったときは null）
async function endVcSession(eventId, eventName) {
  let gjMessage = null;
  try {
    const connection = getVoiceConnection(GUILD_ID);

    // 会議参加者にBotからGJを送信
    const session = db.data.activeVcSessions[eventId];
    if (session && session.participants?.length > 0) {
      const guild = await client.guilds.fetch(GUILD_ID);
      // 参加予定者ロールが設定されていればロール持ちのみ、なければ全員
      const roleId = db.data.eventRoles[eventId];
      let targets = session.participants;
      if (roleId) {
        await guild.members.fetch().catch(() => {});
        const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
        if (role) targets = session.participants.filter(id => role.members.has(id));
      }
      if (targets.length > 0) {
        try {
          const ch = await guild.channels.fetch(ANNOUNCE_CHANNEL_ID);
          const mentions = targets.map(id => `<@${id}>`).join('');
          gjMessage = await ch.send({ content: `${mentions}\n🔥 お前等、ナイス会議参加だったぜ！！俺からお前等全員にGJを送ってやる！！`, allowedMentions: { users: targets } });
          for (const uid of targets) {
            const member = await guild.members.fetch(uid).catch(() => null);
            if (!member) continue;
            // BotからのGJ（GJPのみ付与、GSPなし）
            getGjPoints(db, uid).gjp++;
            ensureMonthlyCounter(db, uid).monthlyGjp++;
            db.data.gjData.history.push({
              from: client.user.id, to: uid, reason: 'ナイス会議参加!!!',
              anonymous: false, channelId: ANNOUNCE_CHANNEL_ID, timestamp: new Date().toISOString(),
            });
            await checkAchievements(db, client, GUILD_ID, uid, 'received', ch);
          }
          await db.write();
        } catch (e) { console.error('会議GJ送信失敗:', e.message); }
      }
    }

    if (connection) connection.destroy();
    await writeParticipantsToCalendar(eventId, eventName);
    delete db.data.activeVcSessions[eventId];
    await db.write();
    console.log(`🎙️ VCセッション終了: "${eventName}"`);
  } catch (e) { console.error(`❌ VCセッション終了失敗:`, e.message); }
  return gjMessage;
}

// 議事録タスクの結果を「ナイス会議参加」メッセージに書き足す（編集なので通知は飛ばない）。
// そのメッセージが無いとき（VC参加者がいない等）は、お知らせチャンネルに1行だけ送る
async function reportMinutesResult(minutesPromise, gjMessage) {
  const line = minutesResultLine(await minutesPromise);
  if (!line) return;
  if (gjMessage) {
    await gjMessage.edit({ content: `${gjMessage.content}\n${line}`, allowedMentions: { parse: [] } });
  } else {
    const ch = await client.channels.fetch(ANNOUNCE_CHANNEL_ID);
    await ch.send({ content: line, allowedMentions: { parse: [] } });
  }
}

// ============================================================
// Discordイベントの監視
// ============================================================
async function closeAttendance(eventId, text, kind) {
  if (!db.data.attendance[eventId]) return;
  await refreshAttendanceMessage(eventId, { text, kind });
}

export function registerEventHandlers() {
  client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    if (newState.guild.id !== GUILD_ID) return;
    const userId = newState.id;
    if (userId === client.user.id) return;
    if (!newState.channelId || newState.channelId === oldState.channelId) return;
    for (const session of Object.values(db.data.activeVcSessions)) {
      if (session.channelId !== newState.channelId) continue;
      if ((db.data.vcExcludeUsers ?? []).includes(userId)) continue;
      if (!session.participants.includes(userId)) {
        session.participants.push(userId);
        await db.write();
        console.log(`🎙️ VC参加記録: ${userId}`);
      }
    }
  });

  client.on(Events.GuildScheduledEventUpdate, async (oldEvent, newEvent) => {
    try {
      if (newEvent.guildId !== GUILD_ID) return;
      const guild = await client.guilds.fetch(GUILD_ID);

      // 開始した回の開始時刻を覚えておく（繰り返しイベントは、終わると次の回の時刻に変わるため）
      db.data.activeEventStarts ??= {};
      const startedAt = db.data.activeEventStarts[newEvent.id];
      const completed = newEvent.status === STATUS_COMPLETED && oldEvent?.status !== STATUS_COMPLETED;
      // 繰り返しイベントは、終了しても COMPLETED にならず、次の回の SCHEDULED に戻る
      const recurringEnded = newEvent.status === STATUS_SCHEDULED && (oldEvent?.status === STATUS_ACTIVE || startedAt !== undefined);

      if (newEvent.status === STATUS_ACTIVE && oldEvent?.status !== STATUS_ACTIVE) {
        console.log(`▶ イベント開始: "${newEvent.name}"`);
        db.data.activeEventStarts[newEvent.id] = newEvent.scheduledStartTimestamp;
        await db.write();
        await startVcSession(newEvent);
      } else if (completed || recurringEnded) {
        console.log(`⏹ イベント完了: "${newEvent.name}"${recurringEnded ? '（繰り返し）' : ''}`);
        const startTs = startedAt ?? (recurringEnded ? oldEvent?.scheduledStartTimestamp : undefined) ?? newEvent.scheduledStartTimestamp;
        if (startedAt !== undefined) { delete db.data.activeEventStarts[newEvent.id]; await db.write(); }
        // 議事録タスクは最初に依頼する（後の処理が失敗しても作られるように。待たない）
        const minutes = requestMinutesTask(newEvent, startTs)
          .catch(err => { console.error('議事録タスク連携エラー:', err.message); return { status: 'failed' }; });
        const gjMessage = await endVcSession(newEvent.id, newEvent.name);
        // 結果を待つと再試行で1分ほどかかることがあるので、メッセージを先に送ってから書き足す（待たない）
        reportMinutesResult(minutes, gjMessage).catch(err => console.error('議事録結果の通知失敗:', err.message));
        await deleteEventRole(guild, newEvent.id);
        await closeAttendance(newEvent.id, '🏁 このイベントは終了しました', 'ended');
        delete db.data.eventMessages[newEvent.id]; // 終わったイベントのメッセージは残す（以後の変更で消さない）
        await db.write();
      } else if (newEvent.status === STATUS_CANCELED) {
        delete db.data.activeEventStarts[newEvent.id];
        // 今日リマインドしていたら、送ったメッセージを消して中止を知らせる（出欠カードも消える）
        await announceEventGone(newEvent, 'canceled');
        await deleteEventRole(guild, newEvent.id);
        await deleteCalendarEvent(newEvent.id, newEvent.name);
        delete db.data.activeVcSessions[newEvent.id];
        await db.write();
        await closeAttendance(newEvent.id, '🚫 このイベントはキャンセルされました', 'canceled');
      } else if (newEvent.status === STATUS_SCHEDULED) {
        // 開始前の時刻変更（延期・前倒し）
        await announceEventMoved(newEvent);
      }
      // 時刻・名前などの変更も含め、cronを即座に更新
      await scheduleEventReminders();
    } catch (e) { console.error('イベント更新処理エラー:', e.message); }
  });

  client.on(Events.GuildScheduledEventCreate, async event => {
    try {
      if (event.guildId !== GUILD_ID) return;
      await scheduleEventReminders();
      await postLateEvent(event);
    } catch (e) { console.error('イベント作成処理エラー:', e.message); }
  });

  client.on(Events.GuildScheduledEventDelete, async event => {
    try {
      if (event.guildId !== GUILD_ID) return;
      const guild = await client.guilds.fetch(GUILD_ID);
      // 今日リマインドしていたら、送ったメッセージを消して削除を知らせる（出欠カードも消える）
      await announceEventGone(event, 'deleted');
      await deleteEventRole(guild, event.id);
      await deleteCalendarEvent(event.id, event.name);
      delete db.data.activeVcSessions[event.id];
      await db.write();
      await closeAttendance(event.id, '🚫 このイベントは削除されました', 'canceled');
      await scheduleEventReminders();
    } catch (e) { console.error('イベント削除処理エラー:', e.message); }
  });
}
