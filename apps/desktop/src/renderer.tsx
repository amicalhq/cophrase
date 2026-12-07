// SPDX-License-Identifier: AGPL-3.0-only

// Desktop renderer entry: the app's screens over MessagePorts to the main process.
import { startRenderer } from './renderer/start.tsx';
import './renderer.css';

startRenderer();
