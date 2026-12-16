'use strict'
const {app, BrowserWindow, dialog, ipcMain, screen, session, shell, desktopCapturer} = require('electron')
const {randomUUID} = require('node:crypto')
const {spawn, execFile} = require('node:child_process')
const {promisify} = require('node:util')
const fs = require('node:fs')
const path = require('node:path')
const {setTimeout: delay} = require('node:timers/promises')

const root = path.join(process.env.LOCALAPPDATA, 'Meeting Room')
const resources = process.resourcesPath
const bin = path.join(resources, 'bin')
const asr = path.join(resources, 'asr')
const addr = '127.0.0.1:18351'
const origin = 'http://' + addr
const instance = randomUUID()
const storageFile = path.join(root, 'storage.json')
const logFile = path.join(root, 'server.log')
fs.mkdirSync(root, {recursive: true})
app.setPath('userData', path.join(root, 'Profile'))
app.setAppUserModelId('com.kaiye.meetingroom')
const tr = (en, zh) => app.getLocale().startsWith('zh') ? zh : en
let win, server, checking = false, quitting = false
let storage = {current: path.join(root, 'Data'), pending: ''}

function saveStorage(next) {
  fs.writeFileSync(storageFile + '.tmp', JSON.stringify(next), 'utf8')
  fs.renameSync(storageFile + '.tmp', storageFile)
  storage = next
}

async function prepareData() {
  if (!fs.existsSync(storageFile)) return
  storage = JSON.parse(fs.readFileSync(storageFile, 'utf8'))
  if (!fs.existsSync(path.join(storage.current, 'meetingroom.db'))) {
    throw Error(tr('Reconnect the drive containing your meetings.', '请重新连接会议数据所在的磁盘。') + '\n' + storage.current)
  }
  if (!storage.pending) return
  try {
    await promisify(execFile)(path.join(asr, 'python.exe'),
      ['-X', 'utf8', '-B', path.join(asr, 'storage.py'), storage.current, storage.pending],
      {windowsHide:true, cwd:asr})
    saveStorage({current: storage.pending, pending: ''})
  } catch (err) {
    saveStorage({...storage, pending: ''})
    dialog.showErrorBox('Meeting Room', tr('Copy failed. Using the original folder.', '复制失败，继续使用原目录。') + '\n' + err.message)
  }
}

async function health() {
  const res = await fetch(origin + '/healthz?update=1', {
    redirect:'error', headers:{Cookie:'meetingRoom=' + instance}, signal:AbortSignal.timeout(2500)
  })
  if (!res.ok || res.headers.get('x-meeting-room-instance') !== instance) throw Error('Port 18351 is in use.')
  await res.text()
  return res.headers.get('x-meeting-room-idle') === '1'
}

async function launch() {
  await prepareData()
  const env = {...process.env}
  for (const key of Object.keys(env)) {
    if (/^(path$|MEETING_ROOM_|TRANSCRIBE_|LIVE_CHUNK_|PYTHON)/i.test(key)) delete env[key]
  }
  Object.assign(env, {
    PATH: bin + path.delimiter + process.env.PATH,
    MEETING_ROOM_DESKTOP:instance, MEETING_ROOM_ADDR:addr,
    MEETING_ROOM_DATA_DIR:storage.current, MEETING_ROOM_WEB_DIR:path.join(resources, 'web'),
    MEETING_ROOM_ASR_DIR:asr, MEETING_ROOM_MODEL_DIR:path.join(root, 'Models')
  })
  const log = fs.openSync(logFile, 'w')
  server = spawn(path.join(bin, 'mr-server.exe'), [], {
    cwd:bin, windowsHide:true, env, stdio:['pipe',log,log]
  })
  fs.closeSync(log)
  server.on('error', fail)
  server.stdin.on('error', () => {})
  server.once('exit', () => {
    if (!quitting) fail(Error(tr('The local server stopped.', '本地服务已停止。')))
  })
  for (let i=0; ; i++) {
    try { await health(); break }
    catch (err) { if (i >= 120) throw err }
    await delay(200)
  }
  const ses = session.defaultSession
  await ses.cookies.set({url:origin, name:'meetingRoom', value:instance, httpOnly:true, sameSite:'strict'})
  const {width,height} = screen.getPrimaryDisplay().workAreaSize
  win = new BrowserWindow({
    width:Math.min(1460,width), height:Math.min(940,height), minWidth:Math.min(width,850),
    minHeight:Math.min(height,520), autoHideMenuBar:true, title:'Meeting Room', show:false,
    icon:path.join(resources, 'logo.ico'), backgroundColor:'#ffffff',
    webPreferences:{
      sandbox:true, contextIsolation:true, nodeIntegration:false, backgroundThrottling:false,
      preload:path.join(__dirname,'preload.cjs')
    }
  })
  win.removeMenu()
  const view = win.webContents
  const trusted = url => typeof url === 'string' && url.startsWith(origin + '/')
  view.on('will-navigate', (ev, url) => { if (!trusted(url)) ev.preventDefault() })
  view.on('will-attach-webview', ev => ev.preventDefault())
  view.setWindowOpenHandler(({url}) => {
    if (/^https:\/\/(github\.com|huggingface\.co|modelscope\.cn)\//i.test(url)) void shell.openExternal(url)
    return {action:'deny'}
  })
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) =>
    wc === view && trusted(view.getURL()) && (permission === 'display-capture' ||
      (permission === 'media' && details.mediaType !== 'video') || permission === 'clipboard-sanitized-write'))
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const ok = wc === view && trusted(details.requestingUrl) && details.isMainFrame
    cb(ok && (permission === 'display-capture' || permission === 'clipboard-sanitized-write' ||
      (permission === 'media' && details.mediaTypes?.every(t => t === 'audio'))))
  })
  // The UI requests display media only for "Mic + system audio". The video
  // track is stopped immediately; the recorder only mixes PCM audio tracks.
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    if (request.frame !== view.mainFrame || !request.audioRequested || !trusted(view.getURL())) return callback({})
    try {
      const sources = await desktopCapturer.getSources({types:['screen'], thumbnailSize:{width:0,height:0}})
      callback(sources[0] ? {video:sources[0], audio:'loopback'} : {})
    } catch { callback({}) }
  })
  ipcMain.handle('meeting-storage', async (event, action) => {
    if (event.senderFrame !== view.mainFrame || !trusted(view.getURL())) throw Error('Access denied')
    if (action === 'chooseStorage') {
      const {filePaths} = await dialog.showOpenDialog(win,{properties:['openDirectory','createDirectory']})
      if (filePaths.length) {
        const pending = path.join(fs.realpathSync(filePaths[0]), 'Meeting Room Data')
        const relative = path.relative(storage.current,pending)
        if (fs.existsSync(pending) || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
          throw Error(tr('Choose a location outside the current folder with no existing Meeting Room Data directory.',
                         '请选择当前目录以外且没有 Meeting Room Data 文件夹的位置。'))
        }
        saveStorage({...storage,pending})
      }
    } else if (action === 'cancelStorage') saveStorage({...storage,pending:''})
    return storage
  })
  win.on('close', async ev => {
    if (quitting) return
    ev.preventDefault()
    if (checking) return
    checking = true
    try {
      if (!await health()) {
        await dialog.showMessageBox(win,{type:'info', message:tr(
          'Stop recording and wait for current tasks to finish before closing Meeting Room.',
          '请先停止录音，等待当前任务完成后再关闭 Meeting Room。')})
        return
      }
      quitting=true
      win.hide()
      server.once('exit', () => app.quit())
      server.stdin.end()
      setTimeout(() => app.quit(), 6000).unref()
    } catch (err) { fail(err) }
    finally { checking=false }
  })
  await win.loadURL(origin + '/')
  if (width <= 1460 || height <= 940) win.maximize()
  win.show()
}

function fail(err) {
  if (quitting) return
  quitting=true
  try { fs.writeFileSync(path.join(root,'startup-error.log'), String(err.stack || err)) } catch {}
  dialog.showErrorBox('Meeting Room',err.message + '\n' + logFile)
  server?.stdin?.end()
  app.quit()
}
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore()
    win?.focus()
  })
  app.whenReady().then(launch).catch(fail)
}
