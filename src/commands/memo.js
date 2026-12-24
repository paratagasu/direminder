// タスクメモ：短いタスク・やること・覚えておくことを雑に投げておき、あとから一覧で見る
// db.data.memos = [{ id, text, authorId, createdAt, private, done, doneAt, link }]
// db.data.memoSeq = 最後に振った番号（#1, #2 …。消しても番号は使い回さない）
import {
  SlashCommandBuilder, ContextMenuCommandBuilder, ApplicationCommandType,
  ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder,
} from 'discord.js';
import { client } from '../client.js';
import { db } from '../db.js';
import { GUILD_ID } from '../config.js';
import { isAdmin, replyLong, EPHEMERAL } from '../util.js';
import { findMemberByDiscordId } from '../members.js';
import { formatJst } from '../time.js';

export const MEMO_MAX_LENGTH = 500;
const DONE_KEEP_DAYS = 30; // 完了したメモは30日たったら自動で消す
export const MEMO_TIDY_THRESHOLD = 10; // 自分のメモがこれを超えたら整理を促す（データが増えすぎないように）

const memos = () => (db.data.memos ??= []);

// 見られるメモ：自分のもの＋他の人の「非公開でない」もの
const visibleTo = (userId) => memos().filter(m => m.authorId === userId || !m.private);
// 完了・削除できる人：書いた本人か管理者
const canEdit = (interaction, m) => m.authorId === interaction.user.id || isAdmin(interaction);

export async function addMemo({ text, authorId, isPrivate = false, link = null }) {
  db.data.memoSeq = (db.data.memoSeq ?? 0) + 1;
  const memo = { id: db.data.memoSeq, text, authorId, createdAt: new Date().toISOString(), private: isPrivate, done: false, doneAt: null, link };
  memos().push(memo);
  await db.write();
  return memo;
}

// 自分のメモ（完了済みも含む）が多すぎるときのひとこと
function tidyHint(userId) {
  const n = memos().filter(m => m.authorId === userId).length;
  return n > MEMO_TIDY_THRESHOLD ? `\n※ メモが${n}件たまってるぜ。こまめに整理しような！（\`/memo-done\`・\`/memo-delete\`）` : '';
}

// 完了してから日数がたったメモを片付ける（一覧を出すときに行う）
async function pruneDone() {
  const limit = Date.now() - DONE_KEEP_DAYS * 24 * 60 * 60 * 1000;
  const before = memos().length;
  db.data.memos = memos().filter(m => !(m.done && Date.parse(m.doneAt) < limit));
  if (db.data.memos.length !== before) await db.write();
}

async function authorName(guild, id) {
  const member = findMemberByDiscordId(id);
  if (member) return member.name;
  const m = guild ? await guild.members.fetch(id).catch(() => null) : null;
  return m?.displayName ?? '不明';
}

function ago(iso) {
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (min < 60) return `${Math.max(min, 0)}分前`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}時間前`;
  if (min < 7 * 24 * 60) return `${Math.floor(min / 60 / 24)}日前`;
  return formatJst(iso, { month: 'numeric', day: 'numeric' });
}

function memoLine(m) {
  const text = m.text.replace(/\s*\n\s*/g, ' / ');
  return `${m.done ? '✅' : '▫️'} **#${m.id}** ${text}${m.link ? ` [元のメッセージ](<${m.link}>)` : ''}　*${ago(m.createdAt)}*${m.private ? ' 🔒' : ''}`;
}

// オートコンプリート：自分が操作できる、未完了（done:true なら完了済みも）のメモ
function memoChoices(interaction, { includeDone }) {
  const q = interaction.options.getFocused().trim();
  return visibleTo(interaction.user.id)
    .filter(m => canEdit(interaction, m) && (includeDone || !m.done))
    .filter(m => !q || m.text.includes(q) || `#${m.id}`.includes(q))
    .slice(-25).reverse()
    .map(m => ({ name: `#${m.id} ${m.done ? '✅ ' : ''}${m.text.replace(/\s+/g, ' ')}`.slice(0, 100), value: m.id }));
}

function findMemo(interaction, id) {
  const m = memos().find(x => x.id === id);
  if (!m || (m.private && m.authorId !== interaction.user.id)) return { error: `❌ メモ #${id} は見つかりません` };
  if (!canEdit(interaction, m)) return { error: '⛔ 書いた本人か管理者だけが操作できます' };
  return { memo: m };
}

export const commands = [
  {
    data: new SlashCommandBuilder().setName('memo-add').setDescription('タスクメモを追加する（やること・覚えておくことを雑に投げておく）')
      .addStringOption(o => o.setName('text').setDescription('内容').setRequired(true).setMaxLength(MEMO_MAX_LENGTH))
      .addBooleanOption(o => o.setName('private').setDescription('自分だけが見られるメモにする（省略時はチーム全員が見られる）')),
    async execute(interaction) {
      const isPrivate = interaction.options.getBoolean('private') ?? false;
      const memo = await addMemo({ text: interaction.options.getString('text').trim(), authorId: interaction.user.id, isPrivate });
      return interaction.reply({ content: `📝 メモ **#${memo.id}** を追加したぜ！${isPrivate ? '（🔒 自分だけ）' : ''}\n> ${memo.text.replace(/\n/g, '\n> ')}${tidyHint(interaction.user.id)}`, flags: EPHEMERAL, allowedMentions: { parse: [] } });
    },
  },
  {
    data: new SlashCommandBuilder().setName('memo-list').setDescription('タスクメモの一覧を見る')
      .addStringOption(o => o.setName('scope').setDescription('だれのメモを見るか（省略時は自分）')
        .addChoices({ name: '自分', value: 'mine' }, { name: 'チーム全員', value: 'all' }))
      .addBooleanOption(o => o.setName('show-done').setDescription('完了したメモも表示する'))
      .addBooleanOption(o => o.setName('show-to-channel').setDescription('結果をチャンネルの全員に見えるように出す（🔒のメモは出さない）')),
    async execute(interaction) {
      const scope      = interaction.options.getString('scope') ?? 'mine';
      const showDone   = interaction.options.getBoolean('show-done') ?? false;
      const toChannel  = interaction.options.getBoolean('show-to-channel') ?? false;
      await interaction.deferReply(toChannel ? {} : { flags: EPHEMERAL });
      await pruneDone();
      const uid = interaction.user.id;
      let list = scope === 'all' ? visibleTo(uid) : memos().filter(m => m.authorId === uid);
      if (toChannel) list = list.filter(m => !m.private); // 全員に見せるときは非公開メモを出さない
      if (!showDone) list = list.filter(m => !m.done);
      if (list.length === 0) {
        return interaction.editReply((scope === 'all' ? '📭 チームのメモはありません' : '📭 あなたのメモはありません（`/memo-add` で追加できます）') + (toChannel ? '' : tidyHint(uid)));
      }
      const guild = await client.guilds.fetch(GUILD_ID).catch(() => null);
      const lines = [];
      if (scope === 'all') {
        // 書いた人ごとにまとめる（自分を先頭に）
        const byAuthor = new Map();
        for (const m of list) { if (!byAuthor.has(m.authorId)) byAuthor.set(m.authorId, []); byAuthor.get(m.authorId).push(m); }
        const authors = [...byAuthor.keys()].sort((a, b) => (a === uid ? -1 : b === uid ? 1 : 0));
        lines.push(`📋 **チームのタスクメモ** (${list.length}件)`);
        for (const a of authors) {
          lines.push('', `**${await authorName(guild, a)}**${a === uid ? '（自分）' : ''}`);
          for (const m of byAuthor.get(a)) lines.push(memoLine(m));
        }
      } else {
        lines.push(`📋 **あなたのタスクメモ** (${list.length}件)`, '');
        for (const m of list) lines.push(memoLine(m));
      }
      lines.push('', '`/memo-done` で完了、`/memo-delete` で削除');
      // 整理のひとことは本人にだけ（チャンネルに出すときは付けない）
      if (!toChannel) { const hint = tidyHint(uid); if (hint) lines.push(hint.trim()); }
      return replyLong(interaction, lines.join('\n'), { ephemeral: !toChannel });
    },
  },
  {
    data: new SlashCommandBuilder().setName('memo-done').setDescription('タスクメモを完了にする（もう一度で未完了に戻す）')
      .addIntegerOption(o => o.setName('memo').setDescription('メモ（入力すると候補が出ます）').setRequired(true).setAutocomplete(true)),
    autocomplete: interaction => interaction.respond(memoChoices(interaction, { includeDone: true })),
    async execute(interaction) {
      const { memo, error } = findMemo(interaction, interaction.options.getInteger('memo'));
      if (error) return interaction.reply({ content: error, flags: EPHEMERAL });
      memo.done = !memo.done;
      memo.doneAt = memo.done ? new Date().toISOString() : null;
      await db.write();
      return interaction.reply({ content: memo.done ? `✅ **#${memo.id}** を完了にしたぜ！お疲れ！` : `▫️ **#${memo.id}** を未完了に戻したぜ`, flags: EPHEMERAL });
    },
  },
  {
    data: new SlashCommandBuilder().setName('memo-delete').setDescription('タスクメモを削除する')
      .addIntegerOption(o => o.setName('memo').setDescription('メモ（入力すると候補が出ます）').setRequired(true).setAutocomplete(true)),
    autocomplete: interaction => interaction.respond(memoChoices(interaction, { includeDone: true })),
    async execute(interaction) {
      const { memo, error } = findMemo(interaction, interaction.options.getInteger('memo'));
      if (error) return interaction.reply({ content: error, flags: EPHEMERAL });
      db.data.memos = memos().filter(m => m !== memo);
      await db.write();
      return interaction.reply({ content: `🗑️ **#${memo.id}** を削除したぜ`, flags: EPHEMERAL });
    },
  },
  // 右クリック →「アプリ」→「タスクメモに追加」：メッセージの本文を下書きにしてメモを作る
  {
    data: new ContextMenuCommandBuilder().setName('タスクメモに追加').setType(ApplicationCommandType.Message),
    async execute(interaction) {
      const msg = interaction.targetMessage;
      const draft = (msg.content || '').slice(0, MEMO_MAX_LENGTH);
      const modal = new ModalBuilder()
        .setCustomId(`memo:${msg.id}`)
        .setTitle('タスクメモに追加')
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('text').setLabel('内容（書き換えてOK）')
              .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(MEMO_MAX_LENGTH)
              .setValue(draft || ' '),
          ),
          new ActionRowBuilder().addComponents(
            new TextInputBuilder().setCustomId('private').setLabel('自分だけのメモにするなら「はい」')
              .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(5),
          ),
        );
      return interaction.showModal(modal);
    },
  },
];

// モーダル送信時（customId: memo:<元メッセージのID>）
export const components = {
  memo: async (interaction) => {
    if (!interaction.isModalSubmit()) return;
    const text = interaction.fields.getTextInputValue('text').trim();
    if (!text) return interaction.reply({ content: '❌ 内容が空です', flags: EPHEMERAL });
    const isPrivate = /^(はい|yes|y|1|ok)$/i.test(interaction.fields.getTextInputValue('private')?.trim() ?? '');
    const [, messageId] = interaction.customId.split(':');
    const link = `https://discord.com/channels/${GUILD_ID}/${interaction.channelId}/${messageId}`;
    const memo = await addMemo({ text, authorId: interaction.user.id, isPrivate, link });
    return interaction.reply({ content: `📝 メモ **#${memo.id}** を追加したぜ！${isPrivate ? '（🔒 自分だけ）' : ''}${tidyHint(interaction.user.id)}`, flags: EPHEMERAL });
  },
};
