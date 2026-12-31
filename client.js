/**
 * Composer switch for fine-grained delegation.
 *
 * One small switch sits at the left of the composer, next to the host's other
 * compact controls. Its state is keyed by the Session's current working
 * directory: enabling it here makes the delegate_fine_grained tool visible to
 * the Agent for this project only; disabling it hides the tool and blocks
 * stale calls in the Host guard. The visible text comes from the Client locale
 * service and the styling uses only host theme tokens.
 */
window.__ModuleLoader__.load({
  id: '@local/fine-grained-delegation',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React
    const NS = 'fine-grained-delegation'
    const API = '/fine-grained-delegation/api'
    const TOGGLE_HEADER = 'x-fine-grained-delegation'

    const zh = {
      label: '精细委派',
      on: '开',
      off: '关',
      loadingShort: '…',
      workingShort: '…',
      retry: '重试',
      project: '当前工作目录',
      ariaOn: '精细委派开关：当前工作目录已开启',
      ariaOff: '精细委派开关：当前工作目录未开启',
      onTitle: '当前工作目录已开启精细委派。点击关闭：本项目模型将不再看到该工具。',
      offTitle: '当前工作目录未开启精细委派。点击开启：模型下一步可使用精细委派。',
      loadingTitle: '正在读取当前工作目录的精细委派开关。',
      savingTitle: '正在保存精细委派开关…',
      ariaLoading: '精细委派开关：正在读取',
      ariaSaving: '精细委派开关：正在保存',
      ariaRetry: '精细委派开关保存或读取失败；点击重试',
      loadingStatus: '精细委派开关：正在读取当前工作目录的状态。',
      savingStatus: '精细委派开关：正在保存。',
      onStatus: '精细委派已为当前工作目录开启。',
      offStatus: '精细委派已为当前工作目录关闭。',
      errorPrefix: '精细委派开关保存或读取失败：',
    }

    const en = {
      label: 'Fine-grained',
      on: 'On',
      off: 'Off',
      loadingShort: '…',
      workingShort: '…',
      retry: 'Retry',
      project: 'Current working directory',
      ariaOn: 'Fine-grained delegation switch: on for this working directory',
      ariaOff: 'Fine-grained delegation switch: off for this working directory',
      onTitle: 'Fine-grained delegation is ON for this working directory. Click to turn it off: the model will no longer see the tool here.',
      offTitle: 'Fine-grained delegation is OFF for this working directory. Click to turn it on: the model can use it from its next step.',
      loadingTitle: 'Reading the fine-grained delegation switch for this working directory.',
      savingTitle: 'Saving the fine-grained delegation switch…',
      ariaLoading: 'Fine-grained delegation switch: loading',
      ariaSaving: 'Fine-grained delegation switch: saving',
      ariaRetry: 'Fine-grained delegation switch: read or save failed; click to retry',
      loadingStatus: 'Fine-grained delegation switch: reading the state for this working directory.',
      savingStatus: 'Fine-grained delegation switch: saving.',
      onStatus: 'Fine-grained delegation is on for this working directory.',
      offStatus: 'Fine-grained delegation is off for this working directory.',
      errorPrefix: 'Could not read or save the fine-grained delegation switch: ',
    }

    const CSS = [
      '.fgd-switch{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;appearance:none;transition:background-color .14s ease,border-color .14s ease,color .14s ease;}',
      '.fgd-switch:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);}',
      '.fgd-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}',
      '.fgd-switch[data-fgd-enabled="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary);}',
      '.fgd-switch[data-fgd-phase="error"]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);}',
      '.fgd-switch[aria-disabled="true"]{opacity:.6;cursor:default;}',
      '.fgd-switch__state{font-weight:500;font-variant-numeric:tabular-nums;}',
      '.fgd-switch__track{position:relative;display:inline-block;width:24px;height:14px;flex:0 0 auto;border-radius:999px;background:var(--dsw-alias-border-l2);transition:background-color .14s ease;}',
      '.fgd-switch[data-fgd-enabled="true"] .fgd-switch__track{background:var(--dsw-alias-brand-primary);}',
      '.fgd-switch__thumb{position:absolute;top:2px;left:2px;width:10px;height:10px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .14s ease;}',
      '.fgd-switch[data-fgd-enabled="true"] .fgd-switch__thumb{transform:translateX(10px);}',
      '.fgd-switch__sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}',
      '@media (max-width:720px){.fgd-switch__state{display:none;}.fgd-switch{padding:0 8px;}}',
      '@media (prefers-reduced-motion:reduce){.fgd-switch,.fgd-switch__track,.fgd-switch__thumb{transition:none;}}',
    ].join('')

    function messageOf(error) {
      if (error instanceof Error) return error.message
      try {
        return String(error)
      } catch {
        return 'unknown error'
      }
    }

    async function readJson(response) {
      try {
        const value = await response.json()
        return value && typeof value === 'object' ? value : null
      } catch {
        return null
      }
    }

    function ProjectSwitch({ sessionId, t }) {
      const [state, setState] = useState({ phase: 'loading', enabled: false, project: '', error: '', retry: null })
      const generation = useRef(0)
      const pendingRef = useRef(false)

      const load = useCallback(async (showLoading) => {
        if (!sessionId) return
        const gen = ++generation.current
        if (showLoading) {
          pendingRef.current = false
          setState({ phase: 'loading', enabled: false, project: '', error: '', retry: null })
        }
        try {
          const response = await fetch(`${API}/state?sessionId=${encodeURIComponent(sessionId)}`, {
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          const payload = await readJson(response)
          if (!response.ok || payload?.ok !== true) {
            throw new Error(typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`)
          }
          if (gen !== generation.current) return
          setState({
            phase: 'ready',
            enabled: payload.enabled === true,
            project: typeof payload.project === 'string' ? payload.project : '',
            error: '',
            retry: null,
          })
        } catch (error) {
          if (gen !== generation.current) return
          setState({ phase: 'error', enabled: false, project: '', error: messageOf(error), retry: { kind: 'load' } })
        }
      }, [sessionId])

      useEffect(() => {
        void load(true)
        const refresh = () => {
          if (pendingRef.current) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void load(false)
        }
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', refresh)
        return () => {
          generation.current += 1
          window.removeEventListener('focus', refresh)
          document.removeEventListener('visibilitychange', refresh)
        }
      }, [load])

      const toggleValue = useCallback(async (next) => {
        if (!sessionId || pendingRef.current) return
        // Invalidate any in-flight lookup: an older GET must not overwrite the
        // value this POST is about to commit.
        const gen = ++generation.current
        pendingRef.current = true
        setState(previous => ({ ...previous, phase: 'saving', error: '', retry: null }))
        try {
          const response = await fetch(`${API}/toggle`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              [TOGGLE_HEADER]: 'toggle',
            },
            body: JSON.stringify({ sessionId, enabled: next }),
          })
          const payload = await readJson(response)
          if (!response.ok || payload?.ok !== true) {
            throw new Error(typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`)
          }
          if (gen !== generation.current) return
          setState({
            phase: 'ready',
            enabled: payload.enabled === true,
            project: typeof payload.project === 'string' ? payload.project : '',
            error: '',
            retry: null,
          })
        } catch (error) {
          if (gen !== generation.current) return
          setState({
            phase: 'error',
            enabled: false,
            project: '',
            error: messageOf(error),
            retry: { kind: 'toggle', enabled: next },
          })
        } finally {
          if (gen === generation.current) pendingRef.current = false
        }
      }, [sessionId])

      if (!sessionId) return null

      const loading = state.phase === 'loading'
      const saving = state.phase === 'saving'
      const busy = loading || saving
      const ready = state.phase === 'ready'
      const shownOn = ready && state.enabled === true
      const stateText = loading
        ? t('loadingShort')
        : saving
          ? t('workingShort')
          : state.phase === 'error'
            ? t('retry')
            : shownOn ? t('on') : t('off')
      const titleBase = loading
        ? t('loadingTitle')
        : saving
          ? t('savingTitle')
          : state.phase === 'error'
            ? `${t('errorPrefix')}${state.error}`
            : shownOn ? t('onTitle') : t('offTitle')
      const title = ready && state.project ? `${titleBase}\n${t('project')}: ${state.project}` : titleBase
      const ariaLabel = loading
        ? t('ariaLoading')
        : saving
          ? t('ariaSaving')
          : state.phase === 'error'
            ? t('ariaRetry')
            : shownOn ? t('ariaOn') : t('ariaOff')
      const announcement = loading
        ? t('loadingStatus')
        : saving
          ? t('savingStatus')
          : state.phase === 'error'
            ? `${t('errorPrefix')}${state.error}`
            : shownOn ? t('onStatus') : t('offStatus')
      const handleClick = () => {
        if (pendingRef.current || busy) return
        if (ready) {
          void toggleValue(!state.enabled)
          return
        }
        if (state.phase === 'error') {
          if (state.retry?.kind === 'toggle') void toggleValue(state.retry.enabled)
          else void load(true)
        }
      }

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h('button', {
          type: 'button',
          className: 'fgd-switch',
          role: ready ? 'switch' : 'button',
          'aria-checked': ready ? shownOn : undefined,
          'aria-label': ariaLabel,
          'aria-busy': busy ? true : undefined,
          'aria-disabled': busy ? true : undefined,
          'data-fgd-enabled': shownOn ? 'true' : 'false',
          'data-fgd-phase': state.phase,
          title,
          onClick: handleClick,
        },
        h('span', { className: 'fgd-switch__label' }, t('label')),
        h('span', { className: 'fgd-switch__state' }, stateText),
        h('span', { className: 'fgd-switch__track', 'aria-hidden': true },
          h('span', { className: 'fgd-switch__thumb' }),
        )),
        h('span', { className: 'fgd-switch__sr', role: 'status', 'aria-live': 'polite' }, announcement),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          'fine-grained-delegation: switch locale',
        )
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'fine-grained-delegation',
          order: 20,
        }, props => h(ProjectSwitch, { sessionId: props.sessionId, t })))
      },
    }
  },
})
