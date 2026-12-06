import React, { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import ZmodemAddon from './zmodem/addon.js'

const App: React.FC = () => {
  const terminalRef = useRef<HTMLDivElement | null>(null)
  const [selectingFile, setSelectingFile] = useState(false)
  const zmodemAddon = useRef<ZmodemAddon | null>(null)

  useEffect(() => {
    if (terminalRef.current == null) return

    const term = new Terminal()

    term.loadAddon(new WebLinksAddon())

    const addon = new ZmodemAddon()
    zmodemAddon.current = addon
    term.loadAddon(addon)

    term.open(terminalRef.current)

    const websocket = new WebSocket('ws://localhost:8081/terminal')
    websocket.binaryType = 'arraybuffer'

    websocket.onopen = () => {
      console.log('WebSocket connected')
      term.writeln('Connected to server')
    }

    websocket.onmessage = (event) => {
      addon.consume(event.data)
    }

    websocket.onclose = (event) => {
      setSelectingFile(false)
      console.log('WebSocket closed:', event.code, event.reason)
      term.writeln(`\r\nConnection closed: ${event.code} ${event.reason}`)
    }

    websocket.onerror = (error) => {
      console.error('WebSocket error:', error)
      term.writeln('\r\nWebSocket error occurred')
    }

    term.onData((data) => {
      // If ZMODEM session is active, maybe we should block input?
      // For now, just send it.
      if (websocket.readyState === WebSocket.OPEN) {
        websocket.send(data)
      }
    })

    addon.zmodemAttach({
      socket: websocket,
      term,
      onOfferEnded: () => setSelectingFile(false),
      onDetect: (type) => {
        if (type === 'send') {
          setSelectingFile(true)
        }
      }
    })

    return () => {
      websocket.close()
      term.dispose()
    }
  }, [])

  const uploadFile = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0]
    if (file === undefined) return
    event.target.value = ''
    void zmodemAddon.current?.sendFile(file)
  }

  const cancelUpload = (): void => {
    zmodemAddon.current?.cancelFileSelection()
    setSelectingFile(false)
  }

  return (
    <div style={{ width: '100vw', height: '100vh', backgroundColor: '#000' }}>
      {selectingFile && (
        <div style={{ position: 'absolute', zIndex: 1, top: 8, right: 8, background: 'white', padding: 8 }}>
          <label>Upload file <input type='file' onChange={uploadFile} /></label>
          <button onClick={cancelUpload}>Cancel</button>
        </div>
      )}
      <div ref={terminalRef} style={{ width: '100%', height: '100%' }} />
    </div>
  )
}

export default App
