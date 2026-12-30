// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { useUi } from './ui';

describe('useUi full-screen to minimized lyrics drawer behavior', () => {
  it('closes the lyrics side panel when transitioning from full-screen to minimized', () => {
    useUi.setState({ sidePanel: 'lyrics', fullScreen: true, fullScreenPhase: 'open' });

    useUi.getState().setFullScreen(false);
    expect(useUi.getState().fullScreenPhase).toBe('closing');
    expect(useUi.getState().sidePanel).toBeNull();

    useUi.getState().finishCloseFullScreen();
    expect(useUi.getState().fullScreen).toBe(false);
    expect(useUi.getState().sidePanel).toBeNull();
  });

  it('allows explicitly toggling lyrics open in the mini player bar', () => {
    useUi.setState({ sidePanel: null, fullScreen: false, fullScreenPhase: 'closed' });

    useUi.getState().toggleSidePanel('lyrics');
    expect(useUi.getState().sidePanel).toBe('lyrics');
  });

  it('preserves the up-next side panel across minimize', () => {
    useUi.setState({ sidePanel: 'up-next', fullScreen: true, fullScreenPhase: 'open' });

    useUi.getState().setFullScreen(false);
    useUi.getState().finishCloseFullScreen();
    expect(useUi.getState().sidePanel).toBe('up-next');
  });
});
