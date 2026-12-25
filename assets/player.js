import { attachPlayback, playbackOptions } from './engine/playback.js?v=1798157445';
import { t } from './i18n.js?v=1798157445';

const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 12 7-12 7z" fill="currentColor" stroke="none"/></svg>';

export function mountPlayer(container, info) {
  const { video, audio } = playbackOptions(info);
  if (!video.length && !audio.length) return null;

  const panel = document.createElement('section');
  panel.className = 'media-player';
  panel.innerHTML = `
    <div class="player-heading">
      <h3 data-i18n="player.title"></h3>
      <button class="btn btn-primary btn-sm player-toggle" type="button" aria-expanded="false" aria-controls="streamPlayerBody">
        <span class="player-play-icon">${PLAY_ICON}</span><span class="player-toggle-label"></span>
      </button>
    </div>
    <div class="player-body" id="streamPlayerBody" hidden>
      <div class="player-controls"></div>
      <div class="player-media"></div>
      <div class="player-feedback" role="status" hidden></div>
      <button class="btn btn-ghost btn-sm player-retry" type="button" hidden data-i18n="player.retry"></button>
    </div>`;
  container.querySelector('.media-top').after(panel);

  const lifecycle = new AbortController();
  const toggle = panel.querySelector('.player-toggle');
  const body = panel.querySelector('.player-body');
  const controls = panel.querySelector('.player-controls');
  const mediaFrame = panel.querySelector('.player-media');
  const feedback = panel.querySelector('.player-feedback');
  const retry = panel.querySelector('.player-retry');
  let mode = video.length ? 'video' : 'audio';
  let videoChoice = video.find((item) => item.format.height > 0 && item.format.height <= 720) || video[0];
  let audioChoice = audio[0];
  let session;
  let feedbackKey;

  function status(key, failed = false) {
    feedbackKey = key;
    feedback.textContent = key ? t(key) : '';
    feedback.hidden = !key;
    feedback.classList.toggle('is-error', failed);
    retry.hidden = !failed;
  }

  function renderChoices() {
    panel.querySelector('h3').textContent = t('player.title');
    panel.querySelector('.player-toggle-label').textContent = t(body.hidden ? 'player.start' : 'player.collapse');
    panel.querySelector('.player-play-icon').hidden = !body.hidden;
    retry.textContent = t('player.retry');
    if (feedbackKey) feedback.textContent = t(feedbackKey);
    const previousFocus = document.activeElement?.dataset.playerChoice;
    controls.replaceChildren();

    function addChoice(key, textKey, choices, selected, label, change) {
      if (choices.length < 2) return;
      const field = document.createElement('label');
      field.className = 'player-choice';
      const name = document.createElement('span');
      name.textContent = t(textKey);
      const select = document.createElement('select');
      select.dataset.playerChoice = key;
      choices.forEach((item, index) => {
        const option = new Option(label(item), String(index), false, item === selected);
        select.add(option);
      });
      select.addEventListener('change', () => {
        change(choices[Number(select.value)]);
        void playSelection();
      });
      field.append(name, select);
      controls.append(field);
      if (previousFocus === key) select.focus();
    }

    if (video.length && audio.length) {
      addChoice('mode', 'player.mode', ['video', 'audio'], mode, (item) => t(`group.${item}`), (item) => { mode = item; });
    }
    if (mode === 'video') {
      addChoice('video', 'player.quality', video, videoChoice, ({ format }) =>
        format.height ? format.quality || `${format.height}p`
          : format.kbps ? `${format.kbps} kbps` : format.quality || format.ext.toUpperCase(),
      (item) => { videoChoice = item; });
    }
    const audioChoices = audioForSelection();
    addChoice('audio', 'player.audioQuality', audioChoices, audioChoices.includes(audioChoice) ? audioChoice : audioChoices[0],
      ({ format }) => [format.codec || format.ext.toUpperCase(), format.kbps ? `${format.kbps} kbps` : ''].filter(Boolean).join(' · '),
      (item) => { audioChoice = item; });
    controls.hidden = !controls.childElementCount;
  }

  function audioForSelection() {
    if (mode === 'audio') return audio;
    return videoChoice.protocol === 'dash' ? audio.filter((item) => item.protocol === 'dash') : [];
  }

  function stopSession() {
    if (!session) return;
    const previous = session;
    session = undefined;
    previous.controller.abort();
    previous.media.pause();
    previous.media.removeAttribute('src');
    previous.media.load();
    previous.media.remove();
  }

  function failPlayback(target) {
    if (session !== target || target.controller.signal.aborted || target.failed) return;
    target.failed = true;
    target.position = target.ready ? target.media.currentTime : target.position;
    target.autoplay = target.ready ? !target.media.paused : target.autoplay;
    target.media.pause();
    target.controller.abort();
    target.media.removeAttribute('src');
    target.media.load();
    status('player.error', true);
  }

  async function playSelection() {
    const previous = session;
    const settled = previous?.ready && !previous.failed;
    const position = settled ? previous.media.currentTime : previous?.position ?? 0;
    const autoplay = settled ? !previous.media.paused && !previous.media.ended : previous?.autoplay ?? true;
    stopSession();

    const media = document.createElement(mode === 'video' ? 'video' : 'audio');
    media.controls = true;
    media.preload = 'metadata';
    media.playsInline = true;
    media.volume = previous?.media.volume ?? 1;
    media.muted = previous?.media.muted ?? false;
    mediaFrame.replaceChildren(media);
    const target = { controller: new AbortController(), media, position, autoplay, ready: false };
    session = target;
    const signal = target.controller.signal;
    media.addEventListener('error', () => {
      if (target.ready) failPlayback(target);
    }, { signal });
    const selectedVideo = mode === 'video' ? videoChoice : null;
    const audioChoices = audioForSelection();
    const selectedAudio = audioChoices.includes(audioChoice) ? audioChoice : audioChoices[0];
    renderChoices();
    status('player.loading');
    try {
      await attachPlayback(media, {
        video: selectedVideo, audio: selectedAudio, duration: info.durationSec,
        position, signal, onError: () => { if (target.ready) failPlayback(target); },
      });
      if (session !== target || signal.aborted) return;
      target.ready = true;
      status('');
      if (target.autoplay) {
        try {
          await media.play();
        } catch (error) {
          if (error.name !== 'AbortError' && error.name !== 'NotAllowedError') failPlayback(target);
        }
      }
    } catch {
      if (!signal.aborted) failPlayback(target);
    }
  }

  toggle.addEventListener('click', () => {
    body.hidden = !body.hidden;
    toggle.setAttribute('aria-expanded', !body.hidden);
    if (body.hidden) stopSession();
    else void playSelection();
    renderChoices();
  });
  retry.addEventListener('click', () => { void playSelection(); });
  document.addEventListener('langchange', renderChoices, { signal: lifecycle.signal });
  renderChoices();

  return {
    pause() {
      if (session) {
        session.autoplay = false;
        session.media.pause();
      }
    },
    destroy() {
      lifecycle.abort();
      stopSession();
      panel.remove();
    },
  };
}
