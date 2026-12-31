# Third-party notices

The application image also carries the programs `ffmpeg` and `ffprobe` of **FFmpeg 9.0.2**
(https://ffmpeg.org), built unmodified from the release tarball
https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz (SHA-256
`8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e`) with the configuration of the
`media-tools` stage of the `Dockerfile`, without `--enable-gpl`. They cut the middle frame of a
Telegram GIF. FFmpeg is licensed under the GNU Lesser General Public License, version 2.1 or later;
its text travels in the image as `/usr/local/share/doc/ffmpeg/COPYING.LGPLv2.1`.

The skills `config/skills/docx`, `config/skills/pdf` and `config/skills/xlsx` come from
https://github.com/anthropics/skills, commit `719bc4d770751e89b8937629f83a2f87bcdef070`, by Anthropic, PBC, under the
Apache License, Version 2.0 (`LICENSE.txt` in each folder). Osinara modified them: script paths in the
instructions point at the sandbox's skill folder, a note on the required Python modules was added, and long
dashes and angle quotes were replaced with plain ones, in the scripts as well.

Osinara includes code adapted from **eve 0.40.0** (https://github.com/vercel/eve, tag `eve@0.40.0`,
commit `6b4950c2d6c71d561ed6bfcac2efc128999d718b`, directory `packages/eve/src/`).

```
eve
Copyright 2026 Vercel, Inc. and contributors

This product includes software developed at Vercel, Inc.
(https://vercel.com/).
```

The adapted code is licensed under the Apache License, Version 2.0, reproduced below. Osinara
modified it. Each file that contains it carries a one-line notice pointing here:

- `agent/runtime/context.ts`
- `agent/runtime/hitl/answer-matching.ts`
- `agent/runtime/hitl/input-requests.ts`
- `agent/runtime/hitl/types.ts`
- `agent/runtime/json.ts`
- `agent/runtime/prompt/skills-section.ts`
- `agent/runtime/prompt/system-prompt.ts`
- `agent/runtime/prompt/turn-instructions.ts`
- `agent/runtime/sandbox/paths.ts`
- `agent/runtime/sandbox/types.ts`
- `agent/runtime/skills/definition.ts`
- `agent/runtime/skills/packages.ts`
- `agent/runtime/telegram/api.test.ts`
- `agent/runtime/telegram/api.ts`
- `agent/runtime/telegram/channel-types.ts`
- `agent/runtime/telegram/handle.ts`
- `agent/runtime/telegram/hitl.ts`
- `agent/runtime/telegram/inbound.test.ts`
- `agent/runtime/telegram/inbound.ts`
- `agent/runtime/telegram/telegram-channel.ts`
- `agent/runtime/telegram/telegram-dispatch.ts`
- `agent/runtime/telegram/telegram-events.ts`
- `agent/runtime/telegram/verify.ts`
- `agent/runtime/tool.ts`
- `agent/runtime/tools/ask-question.ts`
- `agent/runtime/tools/bash.ts`
- `agent/runtime/tools/delegate.ts`
- `agent/runtime/tools/file-state.ts`
- `agent/runtime/tools/glob.ts`
- `agent/runtime/tools/grep.ts`
- `agent/runtime/tools/load-skill.ts`
- `agent/runtime/tools/read-file.ts`
- `agent/runtime/tools/ripgrep-probe.ts`
- `agent/runtime/tools/shell-quote.ts`
- `agent/runtime/tools/todo.ts`
- `agent/runtime/tools/truncate-output.ts`
- `agent/runtime/tools/write-file.ts`
- `agent/runtime/turn/child-turns.ts`
- `agent/runtime/turn/compaction-estimate.ts`
- `agent/runtime/turn/compaction-prompt.ts`
- `agent/runtime/turn/compaction.ts`
- `agent/runtime/turn/lifecycle-observer.ts`
- `agent/runtime/turn/model-call.ts`
- `agent/runtime/turn/model-errors.ts`
- `agent/runtime/turn/model-tools.ts`
- `agent/runtime/turn/prompt-cache.ts`
- `agent/runtime/turn/run-turn.ts`
- `agent/runtime/turn/step-calls.ts`
- `agent/runtime/turn/step-history.ts`
- `agent/runtime/turn/tool-calls.ts`
- `agent/runtime/turn/turn-failure.ts`
- `agent/runtime/turn/turn-skills.ts`
- `agent/runtime/turn/turn-start.ts`

## Apache License, Version 2.0

```

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```
