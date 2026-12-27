const DATABASE_NAME = 'pulse-clinic-offline'
const STORE_NAME = 'staff-actions'
let databasePromise

function openDatabase() {
  if (databasePromise) return databasePromise
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'commandId' })
      }
    }
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close()
        databasePromise = null
      }
      resolve(request.result)
    }
    request.onerror = () => {
      databasePromise = null
      reject(request.error || new Error('Unable to open offline action storage.'))
    }
    request.onblocked = () => {
      databasePromise = null
      reject(new Error('Offline action storage is blocked by another tab.'))
    }
  })
  return databasePromise
}

async function withStore(mode, operation) {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, mode)
    const store = transaction.objectStore(STORE_NAME)
    let result
    try { result = operation(store) } catch (error) { reject(error); return }
    transaction.oncomplete = () => resolve(result?.result)
    transaction.onerror = () => reject(transaction.error || new Error('Offline action storage failed.'))
    transaction.onabort = () => reject(transaction.error || new Error('Offline action storage was interrupted.'))
  })
}

export function saveAction(action) {
  return withStore('readwrite', store => store.put(action))
}

export async function listActions() {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll()
    request.onsuccess = () => resolve(request.result.sort((a, b) => a.createdAt - b.createdAt))
    request.onerror = () => reject(request.error || new Error('Unable to read offline actions.'))
  })
}

export function updateAction(action) {
  return saveAction(action)
}

export function removeAction(commandId) {
  return withStore('readwrite', store => store.delete(commandId))
}
