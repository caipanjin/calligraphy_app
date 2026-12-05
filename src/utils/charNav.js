/**
 * 竖排书法的字符导航。
 *
 * 书法字帖通常自上而下、自右向左排列，因此“下一字”优先向下走一列，
 * 走到列底再左移一列；“上一字”则是反向。
 *
 * 这里把原 CharacterSelector 里嵌在组件中的递归逻辑提取为纯函数，便于测试。
 */

const HIDDEN = Object.freeze({ x: -1, y: -1 });

const getContext = ({ viewBox, width, height }) => ({
  charWidth: viewBox.width,
  charHeight: viewBox.height,
  imageWidth: width,
  imageHeight: height,
});

const isHiddenPosition = (position) => position.x === -1 && position.y === -1;

export const HIDDEN_POSITION = HIDDEN;
export { isHiddenPosition };

/**
 * 下一个字符的位置
 * @param {Object} selectedCharacter - 含 viewBox / width / height 的字符对象
 * @param {number} x - 当前 viewBox 的 x
 * @param {number} y - 当前 viewBox 的 y
 * @param {number} step - 前进几个字符
 */
export const getNextCharacterPosition = (selectedCharacter, x, y, step = 1) => {
  const { charWidth, charHeight, imageWidth, imageHeight } = getContext(selectedCharacter);

  let currentX = x;
  let currentY = y;

  for (let i = 0; i < step; i += 1) {
    let nextX = currentX;
    let nextY = currentY + charHeight;

    // 走到底部：换到左一列的列首
    if (nextY >= imageHeight) {
      nextX -= charWidth;
      nextY = 0;
    }

    if (!(nextX + charWidth / 2 >= 0 && nextY < imageHeight)) {
      return HIDDEN;
    }

    // 目标位置显示不全时，退到上一列的列首
    if (imageWidth - nextX < charWidth / 2 || imageHeight - nextY < charHeight / 2) {
      nextX -= charWidth;
      nextY = 0;
      if (!(
        nextX + charWidth / 2 >= 0 &&
        imageWidth - nextX >= charWidth / 2 &&
        imageHeight - nextY >= charHeight / 2
      )) {
        return HIDDEN;
      }
    }

    currentX = nextX;
    currentY = nextY;
  }

  return { x: currentX, y: currentY };
};

/**
 * 上一个字符的位置
 */
export const getPreviousCharacterPosition = (selectedCharacter, x, y, step = 1) => {
  const { charWidth, charHeight, imageWidth, imageHeight } = getContext(selectedCharacter);

  let currentX = x;
  let currentY = y;

  for (let i = 0; i < step; i += 1) {
    let nextX = currentX;
    let nextY = currentY - charHeight;

    // 走到顶部：换到右一列的列尾
    if (nextY + charHeight / 2 < 0) {
      nextX += charWidth;
      nextY = imageHeight - charHeight;
    }

    if (!(nextX < imageWidth && nextY + charHeight / 2 >= 0)) {
      return HIDDEN;
    }

    // 目标位置显示不全时，转到下一列的列首
    if (imageWidth - nextX < charWidth / 2 || imageHeight - nextY < charHeight / 2) {
      nextX += charWidth;
      nextY = 0;
      if (!(
        nextX < imageWidth &&
        imageWidth - nextX >= charWidth / 2 &&
        imageHeight - nextY >= charHeight / 2
      )) {
        return HIDDEN;
      }
    }

    currentX = nextX;
    currentY = nextY;
  }

  return { x: currentX, y: currentY };
};

/**
 * 自由点选（无字框）的练习索引。
 *
 * 切分失败或字帖没有可切分区域时，App 会提示用户「直接轻触图片选字」。
 * 这条路径没有 grid.index，需要一个稳定的键才能累计「练过几次」。
 *
 * 用**负数**：真实字框索引恒为 [0, boxes.length)，负数永不冲突，
 * 因此续练（`index >= 0` 才跳转）与进度统计都不会被它污染。
 * 坐标量化到 1/32 图宽/高，让「点在同一个字上」落到同一个键，
 * 而不是同一个字点两次就算两个字。
 *
 * @param {{x:number,y:number,width:number,height:number}} viewBox
 * @param {number} width 图片自然宽
 * @param {number} height 图片自然高
 * @returns {number} 负数索引；入参非法时返回 NaN
 */
const FREE_PICK_GRID = 32;

export const freePickIndex = (viewBox, width, height) => {
  if (!viewBox || !width || !height) return Number.NaN;
  const cx = viewBox.x + viewBox.width / 2;
  const cy = viewBox.y + viewBox.height / 2;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return Number.NaN;
  const clampGrid = (v) => Math.min(Math.max(v, 0), FREE_PICK_GRID - 1);
  const qx = clampGrid(Math.floor((cx / width) * FREE_PICK_GRID));
  const qy = clampGrid(Math.floor((cy / height) * FREE_PICK_GRID));
  // -1 起算：0 留给真实索引，整个负数区间归自由点选
  return -(1 + qy * FREE_PICK_GRID + qx);
};

/** 计算当前字符前后的预览位置（前 2、前 1、当前、后 1、后 2） */
export const getCharacterNeighborhood = (selectedCharacter) => {
  const { x, y } = selectedCharacter.viewBox;
  return [
    getPreviousCharacterPosition(selectedCharacter, x, y, 2),
    getPreviousCharacterPosition(selectedCharacter, x, y, 1),
    { x, y },
    getNextCharacterPosition(selectedCharacter, x, y, 1),
    getNextCharacterPosition(selectedCharacter, x, y, 2),
  ];
};
