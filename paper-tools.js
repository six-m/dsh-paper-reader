/**
 * Paper tools: the 18 model-facing operations available only inside the
 * “论文精读” Agent preset. Every tool delegates to paper-store-v3.js and uses
 * the cwd DSH resolves for the executing Agent — never a model-supplied path
 * as the workspace root.
 */

import {
  addAiHighlights, annotationsForAgent, ingestPaper, listCommonNotes, listNotes, listPapers,
  listPdfQuestions, paperInfo, readCommonNote, readNote, readPages, renameCommonNote, renameNote,
  saveAiOutline, saveCommonNote, saveDiscussionSummary, saveNote, searchPaper,
} from './src/host/paper-store-v3.js?v=0.1.1-summarize-new-notes'

export const inject = ['tools', 'workingDirectory']
export const name = 'paper-reader-tools'

const str = description => ({ type: 'string', description })
const int = description => ({ type: 'integer', description })

/**
 * Build a raw DSH ToolDefinition. parameters is JSON Schema; output declares
 * one permissive object value and renders it as model-readable text.
 */
function define(name, description, properties, required, run, render) {
  const parameters = {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  }
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        if (render) return [{ type: 'text', text: render(args, value) }]
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    async execute(args, exec) {
      if (!exec?.agent) throw new Error(`${name} 需要由论文精读会话中的 Agent 调用`)
      const cwd = await ctxWorkingDirectory.ensure(exec.agent, exec.signal)
      const result = await run(args ?? {}, cwd, exec)
      // Tool results must be strict JSON (no undefined object members).
      return JSON.parse(JSON.stringify(result))
    },
  }
}

// Set per activation so a reloaded plugin never keeps an old Context/service.
let ctxWorkingDirectory

function readRender(_args, value) {
  const range = value.pages?.length
    ? `本次读取 p.${value.pages[0].page}–p.${value.pages[value.pages.length - 1].page}`
    : '没有页面'
  const lines = [
    `《${value.title || value.key}》（${value.key}），共 ${value.pageCount} 页；${range}。`,
  ]
  if (value.scannedSuspect) lines.push('注意：该 PDF 几乎没有可抽取文本，可能是扫描件；本插件不做 OCR。')
  for (const page of value.pages || []) lines.push('', `[p.${page.page}]`, page.text)
  if (value.nextStartPage) lines.push('', `后续可从 start_page=${value.nextStartPage} 继续读取。`)
  return lines.join('\n')
}

export function buildPaperTools() {
  return [
    define(
      'paper_list',
      '列出当前工作区 papers/ 中已导入的论文（含 key、标题、页数、文本量、疑似扫描标记、笔记与批注数量）。开始处理前先用它确认 paper key。',
      {}, [],
      async (_args, cwd) => {
        const result = await listPapers(cwd)
        return { count: result.papers.length, papers: result.papers, workspace: result.workspace }
      },
    ),
    define(
      'paper_ingest',
      '导入一个本地 PDF 到工作区 papers/。外部文件只复制不移动，不改源文件；已在 papers/ 的 PDF 原地采用。返回论文 key、页数与文本量。扫描 PDF 可导入但无 OCR。',
      {
        source_path: str('要导入的 PDF 文件路径（绝对路径，或相对于当前工作区的路径）'),
        title: str('可选：用作文件/论文 key 的标题；省略时依次用 PDF 元数据标题、首页标题布局或文件名'),
      }, ['source_path'],
      (args, cwd) => ingestPaper(cwd, args.source_path, args.title),
    ),
    define(
      'paper_info',
      '读取单篇论文的元数据：key、标题、作者、页数、可抽取字符数、是否疑似扫描件，以及 PDF 原始书签目录（page 为 1-based）。不返回整篇正文。',
      { paper: str('论文 key、标题或唯一匹配的标题片段') }, ['paper'],
      (args, cwd) => paperInfo(cwd, args.paper),
    ),
    define(
      'paper_read',
      '按 1-based 页读取论文可抽取文本，每页以 [p.N] 标注。默认从 start_page 起读 3 页，单次最多 8 页；用 nextStartPage 继续分批读。扫描/无文本页会给出占位说明。不要一次要求超长范围。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        start_page: int('起始页，1-based，默认 1'),
        end_page: int('结束页（含），1-based；省略时读 start_page 起的 3 页，超过 8 页会自动截断'),
      }, ['paper'],
      (args, cwd) => readPages(cwd, args.paper, args.start_page ?? 1, args.end_page),
      readRender,
    ),
    define(
      'paper_search',
      '在单篇论文全文中做不区分大小写的检索：优先整短语，否则要求所有词在同一页；返回最多约两段/页的上下文。用结果定位页码后再 paper_read 精读。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        query: str('要检索的短语或由空格分隔的关键词'),
        limit: int('最多返回的上下文段数，1–30，默认 12'),
      }, ['paper', 'query'],
      (args, cwd) => searchPaper(cwd, args.paper, args.query, args.limit ?? 12),
    ),
    define(
      'paper_get_annotations',
      '读取当前论文中由本插件保存的真实批注（高亮/下划线/便签等），按 1-based 原文页过滤。只返回摘录、页码、类型、颜色等，不返回 PDF 原生 link/popup。整理批注前必须先读，不能编造。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        page: int('可选：只读某一页（1-based）'),
      }, ['paper'],
      (args, cwd) => annotationsForAgent(cwd, args.paper, args.page),
    ),
    define(
      'paper_mark_highlights',
      '把挑选出的原文原句加入 AI 高亮队列，由右栏轮询创建真正彩色 PDF 高亮。每句必须是原文同一句的连续片段、8–420 字符，不得改写/省略；后端校验存在性与重复并逐条给出 accepted/rejected 原因。一般挑 4–7 条最值得关注的句子。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        highlights: {
          type: 'array',
          description: '1–12 条要加入队列的原文原句',
          items: {
            type: 'object',
            properties: {
              quote: str('原文中连续同句的精确引用（8–420 字符，不要改写省略）'),
              color: str('可选：yellow、green、pink、blue，或自定义 #rrggbb；默认 yellow'),
              note: str('可选：为什么值得关注的简短备注'),
            },
            required: ['quote'],
            additionalProperties: false,
          },
        },
      }, ['paper', 'highlights'],
      (args, cwd) => addAiHighlights(cwd, args.paper, args.highlights),
    ),
    define(
      'paper_set_outline',
      '保存 AI 生成的论文中文结构化大纲到 ai-outline.json，每个大纲只生成一次。必须在阅读原始目录与必要正文之后调用；8–15 条为佳（后端接受 1–60 条），每条 title 为非空中文标题、page 为 1-based 原文页码、depth 为 0–3 的层级（默认 0）。若当前论文已有 AI 大纲会返回 OUTLINE_EXISTS 且不会覆盖；必须停止并请用户在右栏“AI大纲”面板点击“删除”后再重新生成。右栏“AI大纲”会轮询显示并支持点击跳页。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        items: {
          type: 'array',
          description: '结构化大纲条目（建议 8–15 条）',
          items: {
            type: 'object',
            properties: {
              title: str('中文条目标题'),
              page: int('原文页码，1-based'),
              depth: int('可选：层级 0–3，默认 0'),
            },
            required: ['title', 'page'],
            additionalProperties: false,
          },
        },
      }, ['paper', 'items'],
      (args, cwd) => saveAiOutline(cwd, args.paper, args.items),
    ),
    define(
      'paper_discussion_list',
      '读取当前论文最近的 PDF 追问锚点（最新在前，最多30条，默认10条）：每条含 id、用户追问时选中的原文 quote、question、可能所在页 page 与 askedAt。总结 skill 用它选择讨论范围对应的原文高亮锚点；只读元数据，不读取主会话消息。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        limit: int('可选：读取最近多少条，1–30，默认 10'),
      }, ['paper'],
      async (args, cwd) => listPdfQuestions(cwd, args.paper, { limit: args.limit }),
    ),
    define(
      'paper_save_discussion_summary',
      '每次调用都为本次讨论总结在当前论文的本文笔记目录新建一篇独立的新笔记，并在同一次调用自动把所选 PDF 追问的原文加入 AI 高亮队列（由右栏真实物化）。title 必填：根据本次范围的核心问题/结论取一个简短清晰的标题（建议 8–24 字、最多 40 字符，不要用“讨论总结”这类泛称）；返回的 note 是以该标题命名的新 .md，已存在同名标题时自动加数字后缀成为另一篇新笔记，绝不追加或覆盖旧笔记。anchors 省略时默认最近一次 PDF 追问；自定义范围传 paper_discussion_list 返回的对应 id 数组。工具返回 note、title、createdNew、anchors、highlights（accepted/alreadyHighlighted/rejected/omittedHighlightQuotes），不要谎称失败的高亮已成功。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        title: str('为新笔记拟定的简短清晰标题（建议 8–24 字，最多 40 字符；基于本次范围的核心问题或结论，不用泛称）'),
        content: str('完整、结构清晰、可独立阅读的 Markdown 讨论总结；适合 Markdown/KaTeX 新笔记'),
        anchors: {
          type: 'array',
          description: '可选：本次总结范围对应的 PDF 追问锚点 id；省略则默认最近一次 PDF 追问',
          items: str('paper_discussion_list 返回的锚点 id'),
        },
      }, ['paper', 'title', 'content'],
      (args, cwd) => saveDiscussionSummary(cwd, args.paper, { title: args.title, content: args.content, anchors: args.anchors }),
    ),
    define(
      'paper_note_list',
      '列出当前论文的单篇笔记 notes/<paper-key>/*.md（标题、Markdown 文件名 note、字符数、更新时间）。例如生成速读前先查是否已有《速读.md》。',
      { paper: str('论文 key、标题或唯一匹配的标题片段') }, ['paper'],
      (args, cwd) => listNotes(cwd, args.paper),
    ),
    define(
      'paper_note_read',
      '读取当前论文的一篇单篇笔记正文（不含 frontmatter）。note 是 notes/<paper-key>/ 下的 Markdown 文件名（如 速读.md）。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        note: str('笔记文件名（如 速读.md）'),
      }, ['paper', 'note'],
      (args, cwd) => readNote(cwd, args.paper, args.note),
    ),
    define(
      'paper_note_save',
      '新建或更新当前论文的一篇单篇笔记（notes/<paper-key>/）。正文不能为空；已有同名 title 且未指定 note 时默认追加（中间空行），mode:"replace" 整篇替换。传已存在的 note 可更新并在 title 变化时重命名；新建同名清洗结果冲突自动用“名字 2.md”，绝不覆盖别的笔记。特例：《速读》笔记每个论文只允许创建一次，不存在时用 title:"速读", mode:"replace" 新建；若已有 title 为“速读”或文件为 速读.md，本工具拒绝覆盖/追加/改名（OVERVIEW_EXISTS），此时停止并告知用户直接删除该文件后重新点击速读，不得绕过。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        title: str('笔记标题；新建时必填，更新已有 note 时可省略或改为新标题'),
        content: str('完整 Markdown 正文（非空；公式可用 $...$ / $$...$$）'),
        mode: { type: 'string', enum: ['append', 'replace'], description: '更新已有笔记时：append 追加（默认）或 replace 整篇替换' },
        note: str('可选：要更新的已有 Markdown 文件名，如 速读.md'),
      }, ['paper', 'content'],
      (args, cwd) => saveNote(cwd, args.paper, { title: args.title, content: args.content, mode: args.mode, note: args.note }),
    ),
    define(
      'paper_note_rename',
      '重命名单篇笔记并更新 frontmatter 与 updated；目标文件名冲突时自动加数字后缀，不覆盖其它笔记。《速读》笔记不可重命名（OVERVIEW_EXISTS），用户需直接操作文件删除后才能重新生成速读。',
      {
        paper: str('论文 key、标题或唯一匹配的标题片段'),
        note: str('现有笔记文件名，如 速读.md'),
        new_title: str('新的笔记标题'),
      }, ['paper', 'note', 'new_title'],
      (args, cwd) => renameNote(cwd, args.paper, args.note, args.new_title),
    ),
    define(
      'common_note_list',
      '列出跨论文公共笔记 common-notes/*.md（标题、文件名 note、字符数、更新时间）。仅在跨论文比较、综合、综述或研究计划时使用公共笔记；单篇速读/单篇阅读笔记不用这里。',
      {}, [],
      async (_args, cwd) => listCommonNotes(cwd),
    ),
    define(
      'common_note_read',
      '读取一篇跨论文公共笔记 common-notes/<note> 的正文（不含 frontmatter）。',
      { note: str('公共笔记的 Markdown 文件名，如 跨论文综述.md') }, ['note'],
      (args, cwd) => readCommonNote(cwd, args.note),
    ),
    define(
      'common_note_save',
      '新建或更新跨论文公共笔记 common-notes/<标题>.md（不关联单个 paper key）。只用于跨论文比较/综合/综述/研究计划，不用于单篇速读。正文非空；已有同名 title 默认 append，mode:"replace" 整篇替换；传已有 note 可更新并随 title 改名；同名冲突加数字后缀不覆盖。',
      {
        title: str('公共笔记标题；新建时必填'),
        content: str('完整 Markdown 正文（非空）'),
        mode: { type: 'string', enum: ['append', 'replace'], description: 'append（默认）追加或 replace 整篇替换' },
        note: str('可选：要更新的已有公共笔记文件名'),
      }, ['content'],
      (args, cwd) => saveCommonNote(cwd, { title: args.title, content: args.content, mode: args.mode, note: args.note }),
    ),
    define(
      'common_note_rename',
      '重命名一篇跨论文公共笔记并更新 frontmatter/updated；文件名冲突自动加数字后缀，不覆盖其它公共笔记。',
      {
        note: str('现有公共笔记文件名'),
        new_title: str('新的笔记标题'),
      }, ['note', 'new_title'],
      (args, cwd) => renameCommonNote(cwd, args.note, args.new_title),
    ),
  ]
}

export function apply(ctx) {
  ctxWorkingDirectory = ctx.workingDirectory
  for (const tool of buildPaperTools()) {
    ctx.effect(() => ctx.tools.register(tool), `paper-reader.tools:${tool.name}`)
  }
}
