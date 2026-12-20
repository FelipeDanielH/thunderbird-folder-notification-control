"""Verify native counts, Unity signals and native alert/sound probe branches."""
import json
from pathlib import Path
import sys

directory = Path(sys.argv[1])
expected_steps = {
    'first': [
        'initial-zero',
        'personal-inbox',
        'other-folder',
        'work-unread',
        'same-message-in-inbox-single-selection',
        'work-read',
        'work-unread-again',
        'two-folders-dedupe',
        'shared-read-target',
        'shared-read-both',
        'work-unread-after-both',
        'target-only-live',
    ],
    'restart': [
        'restart',
        'filtered-after-inbox',
        'disabled',
        'reenabled',
    ],
}
expected_transitions = {
    'first': [0, 1, 0, 1, 2, 1, 2, 1],
    'restart': [0, 1, 2, 1, 2, 1, 2],
}

for phase, names in expected_steps.items():
    checks = [
        json.loads(line)
        for line in (directory / f'{phase}-checks.jsonl').read_text().splitlines()
    ]
    signals = [
        json.loads(line)
        for line in (directory / f'{phase}-dbus.jsonl').read_text().splitlines()
        if line.startswith('{')
    ]
    assert [check['step'] for check in checks if 'step' in check] == names, checks
    assert checks[-1].get('result') == 'PASS', checks
    assert len({signal['sender'] for signal in signals}) == 1, signals

    transitions = []
    for signal in signals:
        if signal['time'] > checks[-1]['time']:
            break  # The native shutdown may publish zero.
        properties = signal['properties']
        assert properties['count-visible'] == (properties['count'] > 0), signal
        if not transitions or transitions[-1] != properties['count']:
            transitions.append(properties['count'])

    expected = expected_transitions[phase]
    # A startup may skip the initial zero signal if no listener was attached yet.
    assert transitions in (expected, expected[1:]), (
        phase,
        transitions,
        expected,
    )
    for check in [check for check in checks if 'step' in check]:
        assert check['count'] == check['expected'], check
        before = [signal for signal in signals if signal['time'] <= check['time']]
        assert before, (phase, check)
        signal = before[-1]
        expected_properties = {
            'count': check['expected'],
            'count-visible': check['expected'] > 0,
        }
        assert signal['properties'] == expected_properties, (phase, check, signal)
        print(f"PASS {phase}/{check['step']}: {signal['properties']}")

    if phase == 'first':
        options = [check for check in checks if check.get('probe') == 'options-api']
        assert len(options) == 1, options
        options = options[0]
        assert options['accounts'] == 1, options
        assert options['folders'] >= 1, options
        assert any(uri.endswith('/example-work') for uri in options['selected']), options
        print('PASS first/options-api: Experiment options API is callable')

    if phase == 'restart':
        diagnostics = {
            check['folder']: check
            for check in checks
            if check.get('probe') == 'new-mail-diagnostic'
        }
        assert set(diagnostics) == {'Other', 'example-work'}, diagnostics
        for folder, diagnostic in diagnostics.items():
            assert diagnostic['newMessages'] == 1, diagnostic
            assert len(diagnostic['newKeys']) == 1, diagnostic

        probes = {
            check['case']: check
            for check in checks
            if check.get('probe') == 'alert-filter'
        }
        assert set(probes) == {
            'unselected-other',
            'selected-target-from-root',
            're-unread-no-alert',
            'other-still-filtered-before-disable',
            'native-after-disable',
            'filtered-after-reenable',
        }, probes

        # Unselected folders never trigger native alert or sound branches.
        unselected = probes['unselected-other']
        assert unselected['alerts'] == 0, unselected
        assert unselected['sounds'] == 0, unselected

        # A new message in the selected non-Inbox label triggers both native
        # branches when the account root emits the change.
        selected = probes['selected-target-from-root']
        assert selected['alerts'] == 1, selected
        assert selected['sounds'] == 1, selected
        assert selected['folder'] == 'example-work', selected
        assert selected['uri'].endswith('/example-work'), selected
        assert len(selected['keys']) == 1, selected

        # An unselected folder remains filtered before disabling.
        still_filtered = probes['other-still-filtered-before-disable']
        assert still_filtered['alerts'] == selected['alerts'], still_filtered
        assert still_filtered['sounds'] == selected['sounds'], still_filtered

        # Re-marking an existing read message unread updates the badge but is
        # not a new arrival, so no alert or sound branch runs.
        re_unread = probes['re-unread-no-alert']
        assert re_unread['alerts'] == selected['alerts'], re_unread
        assert re_unread['sounds'] == selected['sounds'], re_unread
        assert re_unread['newMessages'] == 0, re_unread

        # Disabling restores Thunderbird's native unfiltered behavior for
        # alerts/sounds; re-enabling filters the unselected folder again.
        native = probes['native-after-disable']
        assert native['alerts'] == selected['alerts'] + 1, native
        assert native['sounds'] == selected['sounds'] + 1, native
        assert native['folder'] == 'Other', native

        reenabled = probes['filtered-after-reenable']
        assert reenabled['alerts'] == native['alerts'], reenabled
        assert reenabled['sounds'] == native['sounds'], reenabled
        print('PASS restart/native alert and sound filtering branches')

print('PASS all integration checks')
