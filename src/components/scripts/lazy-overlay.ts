/**
 * 延迟加载「点击类浮层」的通用开关。
 *
 * 背景：CategoryBrowserOverlay / TagCloudOverlay 这类浮层的脚本原来随页面一起加载
 * （static import），于是每个页面都要下载并执行它们（含 d3 等依赖），实测占去了
 * DCL 里可观的几百毫秒，而用户绝大多数访问根本不会点开浮层。
 *
 * 做法：
 * - 空闲不加载，只在「有意图」时才 import：指针移入/聚焦触发器 → 预加载，
 *   真正点击时通常已经就绪，用户感知不到延迟；
 * - 万一在模块还没到时就被点击，则拦截这次点击，等模块就绪后重放一次，
 *   保证「点一次就打开」，不需要点两下。
 */

type Loader = () => Promise<unknown>

type ArmOptions = {
  /** 触发器的选择器，例如 '[data-tagcloud-trigger]' */
  trigger: string
  /** 模块加载函数，通常是 () => import('./xxx') */
  load: Loader
  /** 标记，用于全局去重（同一浮层只武装一次） */
  id: string
}

const armed = Symbol.for('cs-wiki.lazy-overlay.armed')

type ArmedWindow = Window & { [armed]?: Record<string, Loader> }

// 重放点击时的标记：带上它的事件不再被本模块拦截
const REPLAY_FLAG = '__lazyOverlayReplay'

function request(loader: Loader) {
  return loader().catch((error) => {
    console.error('[lazy-overlay] 模块加载失败', error)
  })
}

export function armLazyOverlay({ trigger, load, id }: ArmOptions) {
  const scope = window as ArmedWindow
  const registry = (scope[armed] ??= {})
  // 同一个浮层在 ClientRouter 每次导航后都会重新执行脚本，这里只装一次监听
  if (registry[id]) return
  registry[id] = load

  let pending: Promise<unknown> | null = null
  let loaded = false
  const ensure = () =>
    (pending ??= request(load).then(() => {
      // 模块就绪后，后续点击直接交给它自己注册的监听处理
      loaded = true
    }))

  // 意图预加载：鼠标移入 / 键盘聚焦时就先把模块拉下来
  const onIntent = (event: Event) => {
    const target = event.target as Element | null
    if (!target?.closest?.(trigger)) return
    void ensure()
  }
  document.addEventListener('pointerover', onIntent, { capture: true, passive: true })
  document.addEventListener('focusin', onIntent, { capture: true, passive: true })

  // 点击兜底：模块还没到就先拦截，到货后重放这次点击
  document.addEventListener(
    'click',
    (event) => {
      const mouseEvent = event as MouseEvent & { [REPLAY_FLAG]?: boolean }
      // 右键交给浏览器菜单
      if (mouseEvent.button === 2 || mouseEvent[REPLAY_FLAG]) return
      const node = event.target as Element | null
      const hit = node?.closest?.(trigger)
      if (!hit) return

      // 模块已就绪则放行，交给它自己的监听
      if (loaded) return

      // 否则先拦下这次点击，等模块到货后重放，保证「点一次就开」
      event.preventDefault()
      event.stopImmediatePropagation()
      void ensure().then(() => {
        const replay = new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          view: window
        }) as MouseEvent & { [REPLAY_FLAG]?: boolean }
        replay[REPLAY_FLAG] = true
        hit.dispatchEvent(replay)
      })
    },
    { capture: true }
  )
}

/**
 * 只要「意图」就预加载，不拦截点击。用于 wiki 链接预览这类附着在正文链接上的能力。
 */
export function armLazyIntent(selector: string, load: Loader, id: string) {
  const scope = window as ArmedWindow
  const registry = (scope[armed] ??= {})
  if (registry[id]) return
  registry[id] = load

  let pending: Promise<unknown> | null = null
  const ensure = () => (pending ??= request(load))

  const onIntent = (event: Event) => {
    const target = event.target as Element | null
    if (!target?.closest?.(selector)) return
    void ensure()
  }
  document.addEventListener('pointerover', onIntent, { capture: true, passive: true })
  document.addEventListener('focusin', onIntent, { capture: true, passive: true })
}
