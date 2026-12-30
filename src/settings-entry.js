import { mountSettingsForm } from './settings-form.js'

const page = document.body.dataset.page
mountSettingsForm(document.getElementById('form'), { withOpenFile: page === 'popup' })
document.title = 'MD Nav'
