"use client";

import { useState } from "react";
import styles from "./file-preview.module.css";

export function FilePreview() {
  const [text, setText] = useState("Hi");

  return (
    <div className={styles.local}>
      <div className={styles.scene}>
        <label className={styles.paper}>
          <span>hi.txt</span>
          <input
            aria-label="Edit hi.txt"
            aria-describedby="file-hint"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={32}
            value={text}
            onChange={(event) => setText(event.currentTarget.value)}
            placeholder="Type here"
          />
          <span className={styles.edit}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="currentColor">
              <path d="M9 1h2v1h1v1h1v2h-1v1h-1L8 3V2h1zM7 4l3 3-5 5H4v1H1v-3h1V9z" />
            </svg>
            Edit text
          </span>
        </label>
        <div className={styles.wire} aria-hidden="true">
          <svg width="18" height="21" viewBox="0 0 6 7" fill="currentColor">
            <path d="M0 3h4V2H3V1H2V0h1v1h1v1h1v1h1v1H5v1H4v1H3v1H2V6h1V5h1V4H0z" />
          </svg>
        </div>
        <div className={styles.terminal}>
          <div>
            <span aria-hidden="true">$ </span>cat hi.txt
          </div>
          <output aria-label="Terminal output" className={styles.output}>
            {text}
          </output>
        </div>
      </div>
      <p id="file-hint" hidden>
        Local preview. No shell runs.
      </p>
    </div>
  );
}
