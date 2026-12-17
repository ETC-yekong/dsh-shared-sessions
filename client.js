/**
 * dsh-shared-sessions — Client plugin (browser half).
 *
 * The Host half of this bundle (index.js) exports a native schemastery
 * `Config`, but the Web page never renders an entry for a Host plugin by
 * itself: every settings entry is a slot the plugin's own browser code
 * registers. This module registers two:
 *
 *  - `settings.section` — the nav row in the Settings dialog; the
 *    owned page IS this plugin's configuration form.
 *  - `plugins.row.config` — the configuration form on the plugin's row in
 *    the Plugins page, keyed `<package name>#<row id>` (the row id is the
 *    entry `cordis.patch.yml` inserts).
 *
 * Values ride the Host settings document through the `configForms` service
 * (`configForms.get('dsh-shared-sessions')`): reads mirror `settings.describe`,
 * and each `set` lands in the profile patch. The Host plugin re-reads its
 * live configuration on every call, so edits apply without a restart.
 */

window.__ModuleLoader__.load({
  id: 'dsh-shared-sessions',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** The Host plugin's entry id — the row `cordis.patch.yml` inserts. */
    const NAMESPACE = 'dsh-shared-sessions';
    /** The Plugins-page row key: <package name>#<row id>. */
    const ROW_KEY = 'dsh-shared-sessions#dsh-shared-sessions';
    const FS_TYPES = ['auto', 'ntfs', 'exfat', 'ext4'];

    const en = {
      navLabel: 'Shared sessions',
      summaryLoading: 'Shared sessions: loading…',
      summaryUnavailable: 'Shared sessions: not offered by this host',
      summaryOff: 'Shared sessions: disabled',
      summaryOn: 'Shared sessions: enabled',
      summaryMounts: ' · {count} mount rule(s)',
      intro: 'Point session, storage, and attachment data at the shared volume and translate working-directory paths between Windows and Linux.',
      enabled: 'Enabled',
      enabledHint: 'Apply the working-directory translations while the shared volume is in use.',
      fsType: 'Shared volume filesystem',
      fsTypeHint: 'How the shared partition is formatted; auto detects at boot.',
      auto: 'Auto',
      ntfs: 'NTFS',
      exfat: 'exFAT',
      ext4: 'ext4',
      mounts: 'Mount rules',
      mountsHint: 'One rule maps the same directory as Windows spells it to how Linux spells it.',
      windows: 'Windows path',
      linux: 'Linux path',
      dataRootWindows: 'Windows data root',
      dataRootLinux: 'Linux data root',
      dataRootHint: 'Where session/storage/attachment data lives on the shared volume, spelled for each OS. Blank keeps the default dsh home, or $DSH_SHARED_DATA_ROOT. Applied on next start.',
      addMount: 'Add rule',
      removeMount: 'Remove rule',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The host did not accept the change.',
      saved: 'Saved',
    };

    const zh = {
      navLabel: '共享会话',
      summaryLoading: '共享会话：加载中…',
      summaryUnavailable: '共享会话：当前主机未提供',
      summaryOff: '共享会话：已停用',
      summaryOn: '共享会话：已启用',
      summaryMounts: ' · {count} 条挂载规则',
      intro: '将会话、存储与附件数据指向共享分区，并在 Windows 与 Linux 之间自动翻译工作目录路径。',
      enabled: '启用',
      enabledHint: '使用共享卷时应用工作目录翻译。',
      fsType: '共享卷文件系统',
      fsTypeHint: '共享分区的格式；启动时自动检测。',
      auto: '自动',
      ntfs: 'NTFS',
      exfat: 'exFAT',
      ext4: 'ext4',
      mounts: '挂载规则',
      mountsHint: '一条规则把同一个目录在 Windows 下的写法映射为 Linux 下的写法。',
      windows: 'Windows 路径',
      linux: 'Linux 路径',
      dataRootWindows: 'Windows 数据根目录',
      dataRootLinux: 'Linux 数据根目录',
      dataRootHint: '会话/存储/附件数据在共享卷的位置，分别按两个系统的写法填写。留空则使用默认 dsh home，或 $DSH_SHARED_DATA_ROOT。下次启动时生效。',
      addMount: '添加规则',
      removeMount: '删除规则',
      save: '保存',
      saving: '保存中…',
      saveFailed: '主机没有接受该修改。',
      saved: '已保存',
    };

    function fallbackTranslate(key, params) {
      const text = en[key];
      if (text === undefined) return key;
      return String(text).replace(/\{(\w+)\}/g, (_, name) =>
        params && name in params ? String(params[name]) : `{${name}}`);
    }

    /**
     * The configuration scope, fed by the `configForms` service served by the
     * settings provider (`dsh-client-ui-settings`), whose activation is NOT
     * ordered against this client package. Everything here is defensive:
     *
     * - `ctx.get('configForms')` is a SOFT probe (single-arg `ReflectService.get`,
     *   returns `undefined` without throwing when the service is not yet
     *   provided) — no hard `ctx.inject(['configForms'])` dependency, so a
     *   boot that never composes the settings provider cannot take this
     *   client down or leave it waiting on an inject that never fires.
     * - The namespace a form writer targets is resolved from the settings
     *   describe mirror (which lists every entry the Host actually serves),
     *   and RE-BOUND whenever the mirror changes. Resolving our namespace
     *   once at apply time is a real failure mode (see dsh-connect-trae):
     *   the form controller is bound to its namespace forever, and an entry
     *   that appears after the mirror's first load would write to a namespace
     *   the Host does not serve — every write refused, controls still enabled.
     * - Before the mirror answers, the scope reports `unavailable` with
     *   `writable: false`, so the form renders read-only instead of offering
     *   controls that cannot save.
     */
    function makeSettingsScope(getForms) {
      let current;
      let currentOff;
      let refreshedOnce = false;
      const listeners = new Set();
      const notify = () => { for (const listener of [...listeners]) listener(); };
      const scope = {
        getSnapshot: () => current?.getSnapshot()
          ?? { status: 'unavailable', value: undefined, writable: false },
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        set(field, value) {
          if (current === undefined) return Promise.resolve(false);
          return current.set(field, value);
        },
      };
      const rebind = () => {
        let served;
        try {
          const view = getForms?.describe().getSnapshot().view;
          // Exact id check, widened to a suffix/`include:`-style match like
          // dsh-connect-trae does: a bundle-composed entry id can carry a
          // namespace prefix that still ends in this plugin's id.
          served = (view?.namespaces ?? []).find(
            (entry) => entry.ns === NAMESPACE || /dsh-shared-sessions/i.test(entry.ns)
          );
        } catch { /* mirror not ready; stays unavailable */ }
        const next = served === undefined || getForms === undefined
          ? undefined
          : getForms.get(served.ns);
        if (next !== current) {
          currentOff?.();
          current = next;
          currentOff = current?.subscribe(notify);
          notify();
        }
        if (next === undefined && !refreshedOnce) {
          refreshedOnce = true;
          try { getForms?.describe().load?.(); } catch { /* best effort */ }
        }
      };
      rebind();
      try { getForms?.describe().subscribe?.(rebind); } catch { /* best effort */ }
      return scope;
    }

    /**
     * DSH 0.1.0 through 0.1.6 expose the settings transport as
     * `ctx.settingsScope` instead of `ctx.configForms`: `bind({ namespace })`
     * returns a scope with the same snapshot/subscribe/set surface, except
     * `set` resolves `void` rather than a boolean. Adapt that shape so the
     * same form works on those releases too. DSH 0.0.1 had neither service,
     * so the form stays unavailable there and configuration is done through
     * the profile's cordis.patch.yml.
     */
    function makeLegacySettingsScope(binder) {
      let controller;
      try {
        controller = binder.bind({ namespace: NAMESPACE });
      } catch { /* namespace contract unavailable; fall through */ }
      if (!controller) {
        return {
          getSnapshot: () => ({ status: 'unavailable', value: undefined, writable: false }),
          subscribe() { return () => {}; },
          set() { return Promise.resolve(false); },
        };
      }
      return {
        getSnapshot: () => {
          try {
            return controller.getSnapshot();
          } catch {
            return { status: 'unavailable', value: undefined, writable: false };
          }
        },
        subscribe(listener) { return controller.subscribe(listener); },
        set(field, value) {
          return Promise.resolve(controller.set(field, value)).then(() => true);
        },
      };
    }

    function useSnapshot(scope) {
      const [snapshot, setSnapshot] = React.useState(() => scope.getSnapshot());
      React.useEffect(() => scope.subscribe(() => setSnapshot(scope.getSnapshot())), [scope]);
      return snapshot;
    }

    /** The configuration scope, assigned in apply() once a settings service is probed. */
    let scope;

    /** The one-liner the Plugins list shows for this row's configuration. */
    function SharedSessionsSummary({ scope, t }) {
      const translate = t ?? fallbackTranslate;
      const { status, value } = useSnapshot(scope);
      let text;
      if (status === 'loading') text = translate('summaryLoading');
      else if (status === 'unavailable') text = translate('summaryUnavailable');
      else if ((value ?? {}).enabled === false) text = translate('summaryOff');
      else text = translate('summaryOn') + translate('summaryMounts', { count: (value?.mounts ?? []).length });
      return h('span', null, text);
    }

    function style() {
      return {
        form: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0 8px' },
        field: { display: 'flex', flexDirection: 'column', gap: '6px' },
        label: { fontWeight: 600 },
        hint: { fontSize: '12px', opacity: 0.7, margin: 0 },
        row: { display: 'flex', gap: '8px', alignItems: 'center' },
        input: { flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit' },
        select: { padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', width: 'fit-content' },
        checkbox: { width: 16, height: 16 },
        button: { padding: '6px 12px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontWeight: 500 },
        primary: { border: 'none', background: '#247bbf', color: '#fff' },
      };
    }

    /** The settings page body and the row-detail page body share this form. */
    function SharedSessionsPage({ scope, t }) {
      const translate = t ?? fallbackTranslate;
      const snapshot = useSnapshot(scope);
      const value = snapshot.value ?? {};
      const [enabled, setEnabled] = React.useState(value.enabled !== false);
      const [fsType, setFsType] = React.useState(value.fsType ?? 'auto');
      const [mounts, setMounts] = React.useState(() =>
        (value.mounts ?? []).map(mount => ({ windows: mount.windows ?? '', linux: mount.linux ?? '' })));
      const [mountsTouched, setMountsTouched] = React.useState(false);
      const [dataRootWin, setDataRootWin] = React.useState(value.dataRootWindows ?? '');
      const [dataRootLnx, setDataRootLnx] = React.useState(value.dataRootLinux ?? '');
      const [dataRootsTouched, setDataRootsTouched] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [failed, setFailed] = React.useState(false);
      const [saved, setSaved] = React.useState(false);
      const css = style();

      // Track the Host document from outside edits (profile file, other page).
      // `enabled` and `fsType` write immediately, so they follow the document
      // as it settles. `mounts` and the data roots are staged locally until
      // Save: follow document refreshes only until the user edits (first paint
      // after the configForms scope attaches is exactly that case), never
      // clobbering staged edits.
      React.useEffect(() => {
        setEnabled(next => next === (value.enabled !== false) ? next : value.enabled !== false);
        setFsType(current => (value.fsType ?? 'auto') === current ? current : value.fsType ?? 'auto');
        if (!mountsTouched) {
          setMounts((value.mounts ?? []).map(mount => ({ windows: mount.windows ?? '', linux: mount.linux ?? '' })));
        }
        if (!dataRootsTouched) {
          setDataRootWin(value.dataRootWindows ?? '');
          setDataRootLnx(value.dataRootLinux ?? '');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [snapshot]);

      function sameMounts(a, b) {
        return JSON.stringify(a) === JSON.stringify((b ?? []).map(m => ({ windows: m.windows ?? '', linux: m.linux ?? '' })));
      }

      if (snapshot.status === 'loading') return h('p', null, translate('summaryLoading'));
      if (snapshot.status === 'unavailable') return h('p', null, translate('summaryUnavailable'));

      function toggleEnabled(next) {
        setEnabled(next);
        setSaved(false);
        setFailed(false);
        void scope.set('enabled', next);
      }

      function changeFsType(next) {
        setFsType(next);
        setSaved(false);
        setFailed(false);
        void scope.set('fsType', next);
      }

      function patchMount(index, field, text) {
        setSaved(false);
        setFailed(false);
        setMountsTouched(true);
        setMounts(rows => rows.map((row, i) => i === index ? { ...row, [field]: text } : row));
      }

      function addMount() {
        setSaved(false);
        setFailed(false);
        setMountsTouched(true);
        setMounts(rows => [...rows, { windows: '', linux: '' }]);
      }

      function removeMount(index) {
        setSaved(false);
        setFailed(false);
        setMountsTouched(true);
        setMounts(rows => rows.filter((_, i) => i !== index));
      }

      function changeDataRoot(field, text) {
        setSaved(false);
        setFailed(false);
        setDataRootsTouched(true);
        if (field === 'dataRootWindows') setDataRootWin(text);
        else setDataRootLnx(text);
      }

      function saveStaged() {
        const payload = mounts
          .map(row => ({ windows: row.windows.trim(), linux: row.linux.trim() }))
          .filter(row => row.windows !== '' || row.linux !== '');
        const dataRoots = {
          dataRootWindows: dataRootWin.trim(),
          dataRootLinux: dataRootLnx.trim(),
        };
        setBusy(true);
        setFailed(false);
        // dataRoot fields land in the same profile patch: write both in one
        // set() call so the sidecar and document stay consistent.
        void scope.set('dataRootWindows', dataRoots.dataRootWindows)
          .then(() => scope.set('dataRootLinux', dataRoots.dataRootLinux))
          .then(() => scope.set('mounts', payload))
          .then(accepted => {
            setBusy(false);
            if (accepted === false) setFailed(true);
            else {
              setSaved(true);
              setMountsTouched(false); // the staged rows now equal the document
              setDataRootsTouched(false);
              setMounts(payload);
            }
          })
          .catch(() => {
            setBusy(false);
            setFailed(true);
          });
      }

      const mountsDirty = !sameMounts(mounts, value.mounts ?? []);
      const dataRootsDirty = dataRootWin.trim() !== (value.dataRootWindows ?? '')
        || dataRootLnx.trim() !== (value.dataRootLinux ?? '');
      return h('div', { style: css.form },
        h('p', { style: css.hint }, translate('intro')),
        h('label', { style: { ...css.field, flexDirection: 'row', alignItems: 'center', gap: 8 } },
          h('input', { type: 'checkbox', style: css.checkbox, checked: enabled, onChange: e => toggleEnabled(e.target.checked) }),
          h('span', { style: css.label }, translate('enabled')),
        ),
        h('p', { style: css.hint }, translate('enabledHint')),
        h('div', { style: css.field },
          h('label', { style: css.label }, translate('fsType')),
          h('select', { style: css.select, value: fsType, onChange: e => changeFsType(e.target.value) },
            FS_TYPES.map(type => h('option', { key: type, value: type }, translate(type)))),
          h('p', { style: css.hint }, translate('fsTypeHint')),
        ),
        h('div', { style: css.field },
          h('label', { style: css.label }, translate('dataRootWindows')),
          h('input', {
            style: css.input, placeholder: 'D:\\Share\\dsh-data', value: dataRootWin,
            onChange: e => changeDataRoot('dataRootWindows', e.target.value),
          }),
        ),
        h('div', { style: css.field },
          h('label', { style: css.label }, translate('dataRootLinux')),
          h('input', {
            style: css.input, placeholder: '/run/media/you/dsh-data', value: dataRootLnx,
            onChange: e => changeDataRoot('dataRootLinux', e.target.value),
          }),
        ),
        h('p', { style: css.hint }, translate('dataRootHint')),
        h('div', { style: css.field },
          h('label', { style: css.label }, translate('mounts')),
          h('p', { style: css.hint }, translate('mountsHint')),
          mounts.map((row, index) => h('div', { key: index, style: css.row },
            h('input', {
              style: css.input, placeholder: 'D:\\Share', value: row.windows,
              onChange: e => patchMount(index, 'windows', e.target.value),
            }),
            h('input', {
              style: css.input, placeholder: '/run/media/you/Share', value: row.linux,
              onChange: e => patchMount(index, 'linux', e.target.value),
            }),
            h('button', { type: 'button', style: css.button, onClick: () => removeMount(index), title: translate('removeMount'), 'aria-label': translate('removeMount') }, '✕'),
          )),
          h('div', null,
            h('button', { type: 'button', style: css.button, onClick: addMount }, translate('addMount'))),
        ),
        (mountsDirty || dataRootsDirty || saved)
          ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            (mountsDirty || dataRootsDirty)
              ? h('button', {
                type: 'button', style: { ...css.button, ...css.primary }, disabled: busy, onClick: saveStaged,
              }, busy ? translate('saving') : translate('save'))
              : null,
            saved ? h('span', { style: css.hint }, translate('saved')) : null)
          : null,
        failed ? h('p', { role: 'status', style: { color: '#e5484d', margin: 0 } }, translate('saveFailed')) : null,
      );
    }

    /** The entry component: a one-liner for `summary`, the form elsewhere. */
    function SharedSessionsCard(slotProps) {
      const t = typeof slotProps?.t === 'function' ? slotProps.t : undefined;
      return slotProps?.view === 'summary'
        ? h(SharedSessionsSummary, { scope, t })
        : h(SharedSessionsPage, { scope, t });
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const registerLocales = () => ctx.locale.register(NAMESPACE, { en, zh });
        if (typeof ctx.effect === 'function') ctx.effect(registerLocales, 'dsh-shared-sessions: locales');
        else registerLocales();
        const t = ctx.locale.bind(NAMESPACE);

        // Soft-probe the settings provider; never hard-inject it (its
        // activation is not ordered against this client). `ctx.get(name)`
        // returns undefined for an unregistered service instead of throwing.
        // `configForms` is DSH 0.1.7+; 0.1.0-0.1.6 provide `settingsScope`,
        // which binds a namespace directly.
        const forms = ctx.get('configForms');
        if (forms !== undefined && forms !== null) {
          scope = makeSettingsScope(forms);
        } else {
          const legacy = ctx.get('settingsScope');
          scope = legacy && typeof legacy.bind === 'function'
            ? makeLegacySettingsScope(legacy)
            : makeSettingsScope(undefined);
        }

        /**
         * Register one slot entry with the catch INSIDE the callback.
         * `slots.inject()` does not necessarily run its callback now: when the
         * slot is not declared yet it subscribes and runs the callback LATER.
         * A later throw is re-thrown by the renderer's `changed()` handler
         * out of a `queueMicrotask`, where no call-site try/catch can reach
         * it — that is how this client could take the page down (see
         * dsh-connect-trae issue #74). Moving the catch inside the callback
         * turns every refusal into a console line.
         */
        const registerSlot = (slotKey, describe, makeEntry) => {
          const fail = (error) => console.error(`[dsh-shared-sessions] ${describe} failed to register (host provider unaffected):`, error);
          try {
            return ctx.slots.inject(slotKey, () => {
              try {
                return makeEntry();
              } catch (error) {
                fail(error);
                return () => {};
              }
            });
          } catch (error) {
            fail(error);
            return () => {};
          }
        };

        // Settings dialog: a nav row whose owned page is this configuration.
        registerSlot('settings.section', 'settings section page', () => ctx.slots.register({
          name: 'settings.section',
          id: NAMESPACE,
          order: 40,
          label: () => t('navLabel'),
          locale: NAMESPACE,
        }, SharedSessionsCard));

        // Plugins page: the row's configuration control (form + one-liner).
        // Only registered while the Host actually serves our namespace (or
        // when no configForms provider exists to tell us either way).
        const registerRow = () => registerSlot('plugins.row.config', 'plugins row page', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
          locale: NAMESPACE,
        }, SharedSessionsCard));
        if (typeof forms?.whileServed === 'function' && typeof ctx.effect === 'function') {
          ctx.effect(() => forms.whileServed([NAMESPACE], registerRow) ?? registerRow(),
            'dsh-shared-sessions: row page while served');
        } else {
          registerRow();
        }
      },
    };
  },
});
