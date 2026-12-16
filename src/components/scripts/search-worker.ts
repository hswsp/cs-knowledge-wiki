/**
 * 搜索索引的工作线程。
 *
 * 主线程只负责界面与结果渲染；全站 10 MB 正文的分词、建索引、查询都放在这里。
 * 原先这些工作在点击放大镜时于主线程同步跑完（实测阻塞约 2–2.5s，表现为点了
 * 之后页面死住），拆到 Worker 后点击立即弹出搜索框，主线程不再被索引卡住。
 */
import FlexSearch, { type DefaultDocumentSearchResults } from 'flexsearch'

interface ContentDetails {
  slug: string
  title: string
  content: string
  tags: string[]
}

interface ContentIndex {
  [slug: string]: ContentDetails
}

interface Item {
  id: number
  slug: string
  title: string
  content: string
  tags: string[]
  [key: string]: any
}

interface SearchOptions {
  query: string
  limit?: number
  index?: string[]
  tag?: { tags: string }
}

type WorkerRequest =
  { type: 'init'; url: string } | { type: 'search'; id: number; options: SearchOptions }

// Encoder for CJK and other languages
const encoder = (str: string): string[] => {
  const tokens: string[] = []
  let bufferStart = -1
  let bufferEnd = -1
  const lower = str.toLowerCase()

  let i = 0
  for (const char of lower) {
    const code = char.codePointAt(0)!

    const isCJK =
      (code >= 0x3040 && code <= 0x309f) ||
      (code >= 0x30a0 && code <= 0x30ff) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0x20000 && code <= 0x2a6df)

    const isWhitespace = code === 32 || code === 9 || code === 10 || code === 13

    if (isCJK) {
      if (bufferStart !== -1) {
        tokens.push(lower.slice(bufferStart, bufferEnd))
        bufferStart = -1
      }
      tokens.push(char)
    } else if (isWhitespace) {
      if (bufferStart !== -1) {
        tokens.push(lower.slice(bufferStart, bufferEnd))
        bufferStart = -1
      }
    } else {
      if (bufferStart === -1) bufferStart = i
      bufferEnd = i + char.length
    }

    i += char.length
  }

  if (bufferStart !== -1) {
    tokens.push(lower.slice(bufferStart))
  }

  return tokens
}

const index = new FlexSearch.Document<Item>({
  encode: encoder,
  document: {
    id: 'id',
    tag: 'tags',
    index: [
      {
        field: 'title',
        tokenize: 'forward'
      },
      {
        field: 'content',
        tokenize: 'forward'
      },
      {
        field: 'tags',
        tokenize: 'forward'
      }
    ]
  }
})

let indexBuild: Promise<void> | null = null

/** 拉取全站索引并建好 FlexSearch 索引（只做一次）。 */
function ensureIndex(url: string): Promise<void> {
  indexBuild ??= (async () => {
    const response = await fetch(url)
    if (!response.ok) throw new Error('Failed to fetch search index')
    const data = (await response.json()) as ContentIndex

    let id = 0
    for (const [slug, fileData] of Object.entries(data)) {
      index.add(id++, {
        id,
        slug,
        title: fileData.title,
        content: fileData.content,
        tags: fileData.tags
      })
    }
  })()
  return indexBuild
}

// 这个文件只作为 Worker 运行；tsconfig 的 lib 只有 dom，没有 webworker，
// 所以用最小化的作用域类型包一层，避免把 self 当成 Window 的 postMessage。
const scope = self as unknown as {
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerRequest>) => void): void
  postMessage(message: unknown): void
}

scope.addEventListener('message', (event) => {
  const message = event.data
  if (message.type === 'init') {
    ensureIndex(message.url).then(
      () => scope.postMessage({ type: 'ready' }),
      (error) => scope.postMessage({ type: 'error', message: String(error) })
    )
    return
  }

  if (message.type === 'search') {
    const run = indexBuild
      ? indexBuild.then(() => index.searchAsync(message.options))
      : Promise.resolve<DefaultDocumentSearchResults<Item>>([])
    run.then(
      (results) => scope.postMessage({ type: 'results', id: message.id, results }),
      () => scope.postMessage({ type: 'results', id: message.id, results: [] })
    )
  }
})
